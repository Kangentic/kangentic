/**
 * The one tooltip. Every hover text in the renderer is a Tooltip, the full value of text the layout
 * cuts short included; the renderer has no native `title` (`.claude/rules/one-tooltip.md`).
 *
 * Two shapes:
 *  - A LABEL: a word or a sentence, inverted (`bg-fg` on `text-surface`) so it reads like the
 *    platform tip it replaces. It can lead with a 12px icon in its own text colour and end with
 *    the live key chips of a KEYBINDINGS action, and it wraps at 280px, keeping "\n" breaks.
 *  - A RICH tip: the raised panel with a muted outline, an optional header band (icon and title
 *    over a divider), a free-form body and an optional footer. Any of `content`, `header` or
 *    `footer` selects it; `label` is then what a screen reader reads.
 * The label's inverted look also carries the stacked tips: a head over `rows` of actions or facts,
 * or `list`, lines the caller lays out with no head (the sidebar's paused cards).
 *
 * Behaviour (timing and placement live in `utils/tooltip.ts`):
 *  - Opens after TOOLTIP_DWELL_MS of hover. The dwell arms on a pointer MOVE over the trigger,
 *    not on the enter alone: a control that appears under a resting pointer (a button in a
 *    dialog that just opened) only gets boundary events, so it shows nothing until the pointer
 *    moves, and a stray tip cannot eat the Escape meant for that dialog.
 *  - Opens at once when Tab or Shift+Tab moves focus to the trigger (`utils/tab-focus.ts`), and at
 *    once while another tip shows or for TOOLTIP_WARM_MS after one closed. A script's focus and
 *    arrowing inside a menu or a radio group open nothing: the next Escape there belongs to the
 *    dialog or the widget, and a tip would take it.
 *  - Only events inside the trigger's own element count, so a menu it portals out does not arm
 *    its tip through React's bubbling.
 *  - Closes on pointer leave (a tip keyboard focus opened stays until blur), blur, a press or
 *    click of the trigger, Enter or Space on the trigger (a `role="button"` grip acts on the key
 *    with no click), Escape, a scroll of anything holding the trigger, a window resize, and the
 *    window losing focus.
 *  - A hover arms the tip once per visit. Once it has, a close while the pointer stays on the
 *    trigger (Escape, a scroll, a resize, the window losing focus, another tip taking its place)
 *    keeps it shut until the pointer leaves and comes back, as a press always does. Two cases arm
 *    again on the next move instead: a tip held shut and then enabled again, and a tip whose move
 *    an inner trigger took, once the pointer is back on its own area.
 *  - Escape closes ONLY the tip. A `window` capture-phase listener, added only while the tip
 *    shows, stops the key before any menu or dialog listener sees it, so one press undoes one
 *    thing. Focus in a terminal (Escape is the agent interrupt) or a hotkey rebind keeps the key.
 *  - Never takes focus or a click: a `pointer-events: none` body portal. It carries no
 *    `data-dismissable-layer`, which WalkthroughLayer, the pop-out Escape guard and
 *    useClickOutsideToClose would read as an open overlay.
 *  - Adds no element around its trigger. The one child renders as itself with the tip's handlers
 *    chained after its own, so its own layout classes (`flex-1`, `last:`, a `<th>` cell) are
 *    untouched. A disabled control works the same way, because the tip listens to POINTER
 *    events, which Chromium and React both deliver to a disabled button (React suppresses only
 *    its mouse events and click). A click handler is chained only onto a DOM element or a child
 *    that already takes one, because a component can render differently once it has one (Pill
 *    becomes a `<button>`).
 *  - An empty label holds the tip shut, as `enabled={false}` does, so a control passes an
 *    optional tip straight through. A tip held shut never claims an event, so the trigger
 *    around it still shows its own tip.
 *  - The trigger keeps its own accessible name. What the tip adds (a reason, an explanation, the
 *    shortcut) is the trigger's accessible description, set as `aria-description` on the trigger
 *    itself, so it is there without hovering. Chromium exposes it exactly as it does
 *    `aria-describedby`, but it puts no node in the page: a hidden description node in `<body>`
 *    would also answer every page-level text lookup that matches its words. A label that only
 *    repeats the trigger's name is not read twice. A trigger's own `aria-describedby` outranks
 *    `aria-description`, so a trigger that already has one does not hear the tip. A trigger's own
 *    `aria-description` is kept when the tip adds nothing to read.
 *
 * A body portal is the only placement that escapes both ways an in-flow tip fails: an
 * `overflow-hidden` ancestor clips it, and a `backdrop-filter` ancestor turns `position: fixed`
 * into "fixed to that ancestor".
 */

import {
  Fragment,
  isValidElement,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ElementType,
  type FocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { useEffectiveCombo } from '../hooks/useKeybinding';
import { formatCombo, formatComboSegments } from '../utils/keybindings';
import { isRebindCaptureActive } from '../utils/rebind-state';
import { focusCameFromTab, installTabFocusTracker } from '../utils/tab-focus';
import {
  KEY_CHIP_CLASS,
  LABEL_TIP_CLASS,
  LABEL_TIP_ROW_CLASS,
  LABEL_TIP_TEXT_CLASS,
  STACK_TIP_CLASS,
  STACK_TIP_DESTINATION_CLASS,
  STACK_TIP_FACTS_CLASS,
  STACK_TIP_FACTS_HEAD_CLASS,
  STACK_TIP_HEAD_CLASS,
  STACK_TIP_HEAD_WITH_ICON_CLASS,
  STACK_TIP_TITLE_CLASS,
  STACK_TIP_ROWS_CLASS,
  STACK_TIP_ROW_KEYS_CLASS,
  STACK_TIP_RULE_CLASS,
  TIP_BASE_CLASS,
  TIP_KEYS_CLASS,
  TOOLTIP_DWELL_MS,
  claimTip,
  isTipWarm,
  placeTip,
  releaseTip,
  repeatsTriggerName,
  tipDescription,
  type TipPreferredSide,
} from '../utils/tooltip';

export interface TooltipHeader {
  icon?: ReactNode;
  title: string;
}

/**
 * One row of a stacked tip: an action, with the key chips that do it, or a fact led by its mark
 * (`icon`). A tip's rows are all one or all the other.
 */
export interface TooltipRow {
  label: string;
  /** Key chips as drawn, already formatted for the platform (`formatComboSegments`). */
  keys: readonly string[];
  /** The mark that leads a fact. Decorative: the label says it. */
  icon?: ReactNode;
  /** Stamped on the row as `data-tooltip-row`, for a test to find it. */
  id?: string;
}

/** A row that is a fact: its mark, its words, and an id for a test. */
export interface TooltipFact {
  icon: ReactNode;
  label: string;
  id: string;
}

export interface TooltipProps {
  /**
   * Plain text: the label tip itself, and what a screen reader reads for a rich tip. "\n" breaks
   * a line. An empty label with no rich part and no rows holds the tip shut.
   */
  label: string;
  /**
   * The stacked shape, for a control with more than one way to act on it (a link a click and a
   * Ctrl+click open in different browsers): `label` and `detail` become a muted head line, and
   * each row is an action with its chips. One row with no head draws as the plain label tip.
   * Rows with an `icon` are facts about the control instead: the head line keeps the tip's own
   * tone and the control's own shortcut, and each fact follows its mark.
   */
  rows?: readonly TooltipRow[];
  /**
   * Where a link goes, for a stacked tip whose label names the thing and not its address (an
   * artifact's "Board filters, Figma"): the label keeps the tip's own tone and this is the muted
   * line under it, cut with an ellipsis. Not read aloud: an address is noise to a listener.
   */
  destination?: string;
  /** A muted second part under the label (a commit's author under its subject). Label shape only. */
  detail?: string;
  /** A KEYBINDINGS id. Its live combo (the user's override, or the default) is drawn as chips and read. */
  keys?: string;
  /** A leading 12px glyph, drawn in the label's own text colour: pass no colour class. Label shape only. */
  icon?: ReactNode;
  /**
   * A mark before a stacked tip's head line, in the head's muted tone: the host a PR lives on.
   * Stacked shape only, and only on a plain head (no facts, no destination).
   */
  headIcon?: ReactNode;
  /**
   * A muted line under a stacked tip's head, for something about the link that the head does not
   * say (the PR's host is not connected). Read after the head. Stacked shape only.
   */
  note?: string;
  /** A rich tip's body. Any of `content`, `header` or `footer` selects the rich shape. */
  content?: ReactNode;
  header?: TooltipHeader;
  footer?: ReactNode;
  /**
   * A stacked tip whose lines the caller lays out, in the inverted stacked look with no head line
   * (the sidebar's paused cards, one grid row each). `label` is then what a screen reader reads.
   * Pass the lines' own grid and padding; the `STACK_TIP_*` tokens give the muted tone.
   */
  list?: ReactNode;
  /**
   * Whether the label and detail are read as the trigger's description. Default: yes, unless the
   * label only repeats the trigger's own name. The shortcut is always read.
   */
  describe?: boolean;
  /** False holds the tip shut, for example while the trigger's own menu is open. Default true. */
  enabled?: boolean;
  /**
   * `'right'` puts the tip beside the trigger, for a control in a vertical stack along the
   * window's left edge, where a tip above or below covers its neighbour. Default: above, then below.
   */
  side?: TipPreferredSide;
  testId?: string;
  /**
   * ONE element that passes the pointer, focus and click handlers and `aria-description` through
   * to a DOM node. A plain DOM element does; a component must forward them.
   */
  children: ReactElement;
}

/** What Tooltip reads from its child and chains onto it. */
interface TriggerProps {
  onPointerEnter?: (event: ReactPointerEvent<Element>) => void;
  onPointerMove?: (event: ReactPointerEvent<Element>) => void;
  onPointerLeave?: (event: ReactPointerEvent<Element>) => void;
  onPointerDown?: (event: ReactPointerEvent<Element>) => void;
  onClick?: (event: ReactMouseEvent<Element>) => void;
  onKeyDown?: (event: ReactKeyboardEvent<Element>) => void;
  onFocus?: (event: FocusEvent<Element>) => void;
  onBlur?: (event: FocusEvent<Element>) => void;
  'aria-description'?: string;
  'aria-label'?: string;
  children?: ReactNode;
}

interface TipLayerHandle {
  show(mode: 'cold' | 'warm'): void;
  /** `warm` starts the warm window (leave, blur); a cold close (Escape, a press) does not. */
  hide(warm: boolean): void;
}

/** The rich shape: the raised panel with a muted outline. */
const RICH_TIP_CLASS = 'w-max max-w-[calc(100vw-16px)] overflow-hidden border border-fg-muted bg-surface-raised text-fg';

/**
 * Events an inner trigger already answered. A trigger can sit inside another (a PR state badge
 * inside the PR link pill), and pointer and focus events bubble, so without this both tips
 * would arm on one move. The innermost trigger takes the event and the outer one stands down.
 */
const answeredEvents = new WeakSet<Event>();

/** True the first time a trigger sees `event`; false for every trigger it bubbles to after. */
function answerFirst(event: Event): boolean {
  if (answeredEvents.has(event)) return false;
  answeredEvents.add(event);
  return true;
}

function isUsablePointer(event: ReactPointerEvent<Element>): boolean {
  // Touch never hovers: a tap is a press. A held button is a drag crossing the control.
  return event.pointerType !== 'touch' && event.buttons === 0;
}

/**
 * Whether the event happened inside the trigger's own element. React bubbles events through a
 * portal to its React parent, so a menu a trigger renders into `document.body` would otherwise
 * arm the trigger's tip from the menu's rows.
 */
function isOwnEvent(event: { target: EventTarget; currentTarget: Element }): boolean {
  // A pointer or focus event on an element always targets a node.
  return event.currentTarget.contains(event.target as Node);
}

/** Dev-only checks on a trigger, run once when it is first touched. */
function warnAboutTrigger(element: Element): void {
  const where = element.outerHTML.slice(0, 120);
  if (element.hasAttribute('title')) {
    console.error(`Tooltip: the trigger still carries a native title, so two tooltips show: ${where}`);
  }
  const interactive = element.matches('button, a[href], [role="button"], [role="switch"], [role="tab"]');
  const named = element.hasAttribute('aria-label') || element.hasAttribute('aria-labelledby')
    || (element.textContent ?? '').trim() !== '';
  if (interactive && !named) {
    console.error(`Tooltip: the trigger has no accessible name. A tip never names its trigger; give it an aria-label: ${where}`);
  }
}

export function Tooltip(props: TooltipProps): ReactElement {
  const { label, detail, keys, icon, headIcon, note, content, header, footer, list, describe, enabled = true, side, testId, children, rows, destination } = props;
  const child = isValidElement(children) ? (children as ReactElement<TriggerProps>) : null;
  const childProps: TriggerProps = child?.props ?? {};
  const rich = content !== undefined || header !== undefined || footer !== undefined;
  const hasRows = rows !== undefined && rows.length > 0;
  // Whether the tip may open at all. An empty label has nothing to show.
  const active = enabled && (label !== '' || rich || hasRows || list !== undefined);
  const childIsFragment = child?.type === Fragment;

  // The trigger element, taken from the event that opens a tip rather than through a ref, so the
  // child's own ref passes through untouched and nothing has to be merged.
  const triggerRef = useRef<Element | null>(null);
  const layerRef = useRef<TipLayerHandle | null>(null);
  const hoveredRef = useRef(false);
  const armedRef = useRef(false);
  const hoverBlockedRef = useRef(false);
  const pressFocusRef = useRef(false);
  const focusOpenedRef = useRef(false);
  const enabledRef = useRef(active);
  const dwellTimerRef = useRef<number | null>(null);
  const checkedRef = useRef(false);

  const clearDwell = useCallback((): void => {
    if (dwellTimerRef.current === null) return;
    window.clearTimeout(dwellTimerRef.current);
    dwellTimerRef.current = null;
  }, []);

  const takeTrigger = useCallback((element: Element): void => {
    triggerRef.current = element;
    if (!__KANGENTIC_DEV__ || checkedRef.current) return;
    checkedRef.current = true;
    warnAboutTrigger(element);
  }, []);

  const handlePointerEnter = useCallback((event: ReactPointerEvent<Element>): void => {
    if (!isUsablePointer(event) || !isOwnEvent(event)) return;
    hoveredRef.current = true;
    // A fresh enter is a new hover. A keyboard click made while the pointer was elsewhere must
    // not keep this one shut; a press made inside is cleared by the leave that ends it.
    hoverBlockedRef.current = false;
    takeTrigger(event.currentTarget);
  }, [takeTrigger]);

  const handlePointerMove = useCallback((event: ReactPointerEvent<Element>): void => {
    if (!isUsablePointer(event) || !isOwnEvent(event)) return;
    hoveredRef.current = true;
    // A tip held shut lets the move pass to the trigger around it, so a badge with nothing to say
    // does not silence the pill it sits in.
    if (!enabledRef.current) return;
    if (!answerFirst(event.nativeEvent)) {
      // An inner trigger owns this move, so this one stands down until the pointer is back on
      // its own area.
      if (!armedRef.current) return;
      armedRef.current = false;
      clearDwell();
      layerRef.current?.hide(true);
      return;
    }
    if (armedRef.current || hoverBlockedRef.current) return;
    takeTrigger(event.currentTarget);
    armedRef.current = true;
    if (isTipWarm(performance.now())) {
      layerRef.current?.show('warm');
      return;
    }
    dwellTimerRef.current = window.setTimeout(() => {
      dwellTimerRef.current = null;
      if (hoveredRef.current && !hoverBlockedRef.current && enabledRef.current) layerRef.current?.show('cold');
    }, TOOLTIP_DWELL_MS);
  }, [clearDwell, takeTrigger]);

  const handlePointerLeave = useCallback((): void => {
    hoveredRef.current = false;
    armedRef.current = false;
    hoverBlockedRef.current = false;
    clearDwell();
    if (!focusOpenedRef.current) layerRef.current?.hide(true);
  }, [clearDwell]);

  const handlePointerDown = useCallback((): void => {
    hoverBlockedRef.current = true;
    pressFocusRef.current = true;
    clearDwell();
    layerRef.current?.hide(false);
    // The focus a press gives the trigger arrives before the release, so the release ends the
    // "this focus came from a press" window.
    const release = (): void => {
      pressFocusRef.current = false;
      window.removeEventListener('pointerup', release, true);
      window.removeEventListener('pointercancel', release, true);
    };
    window.addEventListener('pointerup', release, true);
    window.addEventListener('pointercancel', release, true);
  }, [clearDwell]);

  const handleClick = useCallback((): void => {
    // A keyboard Enter or Space click, or the click a press ends in.
    hoverBlockedRef.current = true;
    clearDwell();
    layerRef.current?.hide(false);
  }, [clearDwell]);

  const handleKeyDown = useCallback((event: ReactKeyboardEvent<Element>): void => {
    // Enter or Space on the trigger itself is a press even where no click follows: a
    // `role="button"` div such as a drag grip acts on the keydown. Left up, the tip would take
    // the Escape that cancels what the key started.
    if (event.target !== event.currentTarget) return;
    if (event.key === 'Enter' || event.key === ' ') handleClick();
  }, [handleClick]);

  const handleFocus = useCallback((event: FocusEvent<Element>): void => {
    if (!enabledRef.current) return;
    if (!isOwnEvent(event)) return;
    if (!answerFirst(event.nativeEvent)) return;
    if (pressFocusRef.current) return;
    // Only the user stepping here with Tab opens a tip: not a script's focus after some other key
    // (a confirm focusing its close button), and not arrowing inside a menu or a radio group,
    // where the next Escape belongs to that widget.
    if (!focusCameFromTab()) return;
    takeTrigger(event.currentTarget);
    focusOpenedRef.current = true;
    clearDwell();
    layerRef.current?.show(isTipWarm(performance.now()) ? 'warm' : 'cold');
  }, [clearDwell, takeTrigger]);

  const handleBlur = useCallback((event: FocusEvent<Element>): void => {
    const next = event.relatedTarget;
    if (next instanceof Node && event.currentTarget.contains(next)) return;
    pressFocusRef.current = false;
    // Cleared here and not left to handleHidden: the early return below keeps a tip the pointer
    // holds without closing it, and that tip must still close on the leave that follows.
    focusOpenedRef.current = false;
    // A tip the pointer is still holding open outlives the focus.
    if (hoveredRef.current && armedRef.current && !hoverBlockedRef.current) return;
    layerRef.current?.hide(true);
  }, []);

  // Whatever closed the tip (Escape, a press, a scroll, another tip), the one focus opened is
  // gone, so the next tip a hover opens closes on leave again.
  const handleHidden = useCallback((): void => {
    focusOpenedRef.current = false;
  }, []);

  useLayoutEffect(() => {
    enabledRef.current = active;
    if (active) return;
    // Disarmed as well as hidden, so the tip arms again on the next move once it is enabled,
    // even with the pointer still resting on the trigger.
    armedRef.current = false;
    // The hide below clears it through handleHidden whenever a tip shows, and focus sets it only
    // as it shows one. Cleared here as well so this effect does not lean on that pairing.
    focusOpenedRef.current = false;
    clearDwell();
    layerRef.current?.hide(false);
  }, [active, clearDwell]);

  useEffect(() => clearDwell, [clearDwell]);

  useEffect(() => {
    installTabFocusTracker();
  }, []);

  useEffect(() => {
    if (__KANGENTIC_DEV__ && childIsFragment) {
      console.error('Tooltip: the trigger is a Fragment, which takes no handlers, so its tip never opens. Pass one element.');
    }
  }, [childIsFragment]);

  // Every tip reads the store, but its selector returns nothing unless it has keys, so a tip
  // re-renders only when its own shortcut is rebound.
  const combo = useEffectiveCombo(keys);
  const triggerName = childProps['aria-label']
    ?? (typeof childProps.children === 'string' ? childProps.children : undefined);
  const readLabel = describe ?? !repeatsTriggerName(label, triggerName);
  // A stacked tip reads its head, then each action with its keys.
  const rowsRead = hasRows
    ? rows.map((row) => (row.keys.length > 0 ? `${row.label} (${row.keys.join('+')})` : row.label)).join('\n')
    : '';
  // A tip held shut describes nothing either: its detail or shortcut alone would be read for a
  // tip no one can open.
  const description = active
    ? [
        tipDescription({
          label,
          readLabel,
          combo: combo === '' ? '' : formatCombo(combo),
          detail: describe === false ? undefined : detail,
        }),
        hasRows ? note ?? '' : '',
        rowsRead,
      ].filter((part) => part !== '').join('\n')
    : '';

  if (child === null) return <>{children}</>;

  // The child re-rendered as itself with the tip's handlers chained after its own. Plain JSX on
  // the child's own type rather than cloneElement: React 19 keeps `ref` in props, so the spread
  // carries the child's ref through.
  const Trigger = child.type as ElementType;
  // A component with no click of its own gets none: Pill renders a <button> once it has an
  // `onClick`. The press handler already closes the tip; only a keyboard Enter or Space, which
  // such a child does not answer, goes without the close.
  const intrinsic = typeof child.type === 'string';
  const chainClick = intrinsic || childProps.onClick !== undefined;
  const clickProps = chainClick
    ? {
        onClick: (event: ReactMouseEvent<Element>) => {
          childProps.onClick?.(event);
          handleClick();
        },
      }
    : {};
  // The same rule for a key handler: never handed to a component that did not ask for one.
  const chainKeyDown = intrinsic || childProps.onKeyDown !== undefined;
  const keyDownProps = chainKeyDown
    ? {
        onKeyDown: (event: ReactKeyboardEvent<Element>) => {
          childProps.onKeyDown?.(event);
          handleKeyDown(event);
        },
      }
    : {};
  return (
    <>
      <Trigger
        {...child.props}
        {...clickProps}
        {...keyDownProps}
        onPointerEnter={(event: ReactPointerEvent<Element>) => {
          childProps.onPointerEnter?.(event);
          handlePointerEnter(event);
        }}
        onPointerMove={(event: ReactPointerEvent<Element>) => {
          childProps.onPointerMove?.(event);
          handlePointerMove(event);
        }}
        onPointerLeave={(event: ReactPointerEvent<Element>) => {
          childProps.onPointerLeave?.(event);
          handlePointerLeave();
        }}
        onPointerDown={(event: ReactPointerEvent<Element>) => {
          childProps.onPointerDown?.(event);
          handlePointerDown();
        }}
        onFocus={(event: FocusEvent<Element>) => {
          childProps.onFocus?.(event);
          handleFocus(event);
        }}
        onBlur={(event: FocusEvent<Element>) => {
          childProps.onBlur?.(event);
          handleBlur(event);
        }}
        aria-description={description === '' ? childProps['aria-description'] : description}
      />
      <TipLayer
        handleRef={layerRef}
        triggerRef={triggerRef}
        onHidden={handleHidden}
        rich={rich}
        label={label}
        detail={detail}
        rows={hasRows ? rows : undefined}
        destination={destination}
        combo={combo}
        icon={icon}
        headIcon={headIcon}
        note={note}
        content={content}
        header={header}
        footer={footer}
        list={list}
        side={side}
        testId={testId}
      />
    </>
  );
}

function TipKeys({ combo }: { combo: string }): ReactElement {
  return <TipChips segments={formatComboSegments(combo)} className={TIP_KEYS_CLASS} />;
}

/** Key chips, from segments already formatted for the platform. */
function TipChips({ segments, className }: { segments: readonly string[]; className: string }): ReactElement {
  return (
    <span className={className} data-tooltip-part="keys">
      {segments.map((segment, index) => (
        <kbd key={`${index}-${segment}`} className={KEY_CHIP_CLASS}>{segment}</kbd>
      ))}
    </span>
  );
}

interface TipLayerProps {
  handleRef: RefObject<TipLayerHandle | null>;
  triggerRef: RefObject<Element | null>;
  /** Called on every close of a shown tip, whatever closed it. */
  onHidden: () => void;
  /** The rich shape: Tooltip decides it, since it also decides whether the tip opens at all. */
  rich: boolean;
  label: string;
  detail?: string;
  /** The stacked shape's actions; absent for a plain label tip. */
  rows?: readonly TooltipRow[];
  /** A link's address, drawn under the head of a stacked tip. */
  destination?: string;
  /** The live combo in canonical form, or '' for no keys. */
  combo: string;
  icon?: ReactNode;
  headIcon?: ReactNode;
  note?: string;
  content?: ReactNode;
  header?: TooltipHeader;
  footer?: ReactNode;
  /** A stacked tip's caller-drawn lines (TooltipProps.list). */
  list?: ReactNode;
  side?: TipPreferredSide;
  testId?: string;
}

/**
 * The tip itself, and everything that lives only while it shows. It owns the open state, so
 * opening a tip re-renders this layer and never the trigger's subtree.
 */
function TipLayer(props: TipLayerProps): ReactElement | null {
  const { handleRef, triggerRef, onHidden, rich, label, detail, rows, destination, combo, icon, headIcon, note, content, header, footer, list, side, testId } = props;
  // The stacked shape: a head line over the actions, or two actions and more. One
  // action with nothing above it is the plain label tip, drawn below as one.
  const head = [label, detail ?? ''].filter((part) => part !== '').join('. ');
  const listed = !rich && list !== undefined;
  const stacked = !rich && !listed && rows !== undefined && (rows.length > 1 || head !== '' || rows.some((row) => row.icon !== undefined));
  const soleRow = !rich && rows !== undefined && !stacked ? rows[0] : undefined;
  const facts = stacked && rows !== undefined && rows.some((row) => row.icon !== undefined);
  const [shown, setShown] = useState<'cold' | 'warm' | null>(null);
  const shownRef = useRef<'cold' | 'warm' | null>(null);
  const tipRef = useRef<HTMLDivElement | null>(null);
  const hideRef = useRef<(warm: boolean) => void>(() => {});
  // A stable identity for the shared one-tip-at-a-time slot. Another tip claiming the slot
  // replaces this one, which is a warm close: the pointer is already on the next trigger.
  const [replaceThisTip] = useState(() => (): void => hideRef.current(true));

  const hide = useCallback((warm: boolean): void => {
    if (shownRef.current === null) return;
    shownRef.current = null;
    releaseTip(replaceThisTip, warm, performance.now());
    setShown(null);
    onHidden();
  }, [replaceThisTip, onHidden]);

  const show = useCallback((mode: 'cold' | 'warm'): void => {
    if (shownRef.current !== null) return;
    claimTip(replaceThisTip);
    shownRef.current = mode;
    setShown(mode);
  }, [replaceThisTip]);

  useLayoutEffect(() => {
    hideRef.current = hide;
  }, [hide]);

  useImperativeHandle(handleRef, () => ({ show, hide }), [show, hide]);

  useEffect(() => () => {
    if (shownRef.current === null) return;
    shownRef.current = null;
    releaseTip(replaceThisTip, true, performance.now());
  }, [replaceThisTip]);

  const position = useCallback((): void => {
    const tip = tipRef.current;
    const trigger = triggerRef.current;
    if (tip === null || trigger === null) return;
    const anchor = trigger.getBoundingClientRect();
    if (!trigger.isConnected || (anchor.width === 0 && anchor.height === 0)) {
      hide(false);
      return;
    }
    // offsetWidth/offsetHeight, not the rect: a cold tip enters from a scaled transform, and a
    // rect measured mid-animation reads short.
    const placement = placeTip(
      anchor,
      { width: tip.offsetWidth, height: tip.offsetHeight },
      { width: window.innerWidth, height: window.innerHeight },
      side,
    );
    tip.style.left = `${placement.left}px`;
    tip.style.top = `${placement.top}px`;
    tip.style.transformOrigin = placement.side === 'right' ? 'left center' : placement.side === 'above' ? 'bottom center' : 'top center';
    tip.dataset.side = placement.side;
  }, [hide, side, triggerRef]);

  // Before paint, so the first frame is already in place.
  useLayoutEffect(() => {
    if (shown !== null) position();
  }, [shown, position]);

  // A layout effect, not a passive one: the Escape listener has to be attached in the same commit
  // that mounts the tip. A passive effect runs after the tip is painted, and an Escape landing in
  // that gap reached the dialog under it and closed it along with the tip.
  useLayoutEffect(() => {
    if (shown === null) return;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.isComposing) return;
      hide(false);
      if (isRebindCaptureActive()) return;
      const focused = document.activeElement;
      if (focused instanceof Element && focused.closest('.xterm') !== null) return;
      event.stopPropagation();
    };
    const handleScroll = (event: Event): void => {
      const target = event.target;
      const trigger = triggerRef.current;
      // Only a scroll that moves the trigger: a terminal streaming output elsewhere must not
      // close a tip on a header button.
      if (target === document || (target instanceof Node && trigger !== null && target.contains(trigger))) hide(false);
    };
    const closeCold = (): void => hide(false);
    const observer = new ResizeObserver(() => position());
    if (tipRef.current !== null) observer.observe(tipRef.current);
    if (triggerRef.current !== null) observer.observe(triggerRef.current);
    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('scroll', handleScroll, { capture: true, passive: true });
    window.addEventListener('resize', closeCold);
    window.addEventListener('blur', closeCold);
    return () => {
      observer.disconnect();
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('scroll', handleScroll, true);
      window.removeEventListener('resize', closeCold);
      window.removeEventListener('blur', closeCold);
    };
  }, [shown, hide, position, triggerRef]);

  if (shown === null) return null;
  return createPortal(
    <div
      ref={tipRef}
      role="tooltip"
      data-tooltip=""
      data-shape={rich ? 'rich' : stacked || listed ? 'stack' : 'label'}
      data-testid={testId}
      className={`${TIP_BASE_CLASS} ${rich ? RICH_TIP_CLASS : stacked || listed ? STACK_TIP_CLASS : LABEL_TIP_CLASS}${shown === 'cold' ? ' overlay-popover-in' : ''}`}
    >
      {listed ? (
        <div data-tooltip-part="list">{list}</div>
      ) : stacked && rows !== undefined ? (
        <>
          {head !== '' && (
            <>
              {facts ? (
                <div data-tooltip-part="head" className={STACK_TIP_FACTS_HEAD_CLASS}>
                  <span>{head}</span>
                  {combo !== '' && <TipChips segments={formatComboSegments(combo)} className={TIP_KEYS_CLASS} />}
                </div>
              ) : destination !== undefined && destination !== '' ? (
                <>
                  <div data-tooltip-part="head" className={STACK_TIP_TITLE_CLASS}>{head}</div>
                  <div data-tooltip-part="destination" className={STACK_TIP_DESTINATION_CLASS}>{destination}</div>
                </>
              ) : headIcon !== undefined && headIcon !== null ? (
                <div data-tooltip-part="head" className={STACK_TIP_HEAD_WITH_ICON_CLASS}>
                  <span aria-hidden="true" data-tooltip-part="head-icon" className="flex shrink-0">{headIcon}</span>
                  <span className="truncate">{head}</span>
                </div>
              ) : (
                <div data-tooltip-part="head" className={STACK_TIP_HEAD_CLASS}>{head}</div>
              )}
              {note !== undefined && note !== '' && (
                <div data-tooltip-part="note" className={STACK_TIP_HEAD_CLASS}>{note}</div>
              )}
              <div aria-hidden="true" className={STACK_TIP_RULE_CLASS} />
            </>
          )}
          <div className={facts ? STACK_TIP_FACTS_CLASS : STACK_TIP_ROWS_CLASS}>
            {rows.map((row) => (
              <Fragment key={row.id ?? row.label}>
                {facts && <span aria-hidden="true" className="flex">{row.icon}</span>}
                <span data-tooltip-row={row.id}>{row.label}</span>
                {!facts && <TipChips segments={row.keys} className={STACK_TIP_ROW_KEYS_CLASS} />}
              </Fragment>
            ))}
          </div>
        </>
      ) : soleRow !== undefined ? (
        <span className={LABEL_TIP_ROW_CLASS}>
          <span className={LABEL_TIP_TEXT_CLASS} data-tooltip-row={soleRow.id}>{soleRow.label}</span>
          {soleRow.keys.length > 0 && <TipChips segments={soleRow.keys} className={TIP_KEYS_CLASS} />}
        </span>
      ) : rich ? (
        <>
          {header !== undefined && (
            <div data-tooltip-part="header" className="flex items-center gap-2 border-b border-edge bg-surface-hover/40 px-3 py-2">
              {header.icon !== undefined && (
                <span aria-hidden="true" className="flex shrink-0 text-tooltip-rich-muted [&>svg]:size-[13px]">{header.icon}</span>
              )}
              <span className="font-semibold">{header.title}</span>
            </div>
          )}
          {content !== undefined && (
            <div data-tooltip-part="body" className="px-3 py-2.5">{content}</div>
          )}
          {footer !== undefined && (
            <div data-tooltip-part="footer" className="border-t border-edge px-3 py-1.5 text-tooltip-rich-muted">{footer}</div>
          )}
        </>
      ) : (
        <span className={LABEL_TIP_ROW_CLASS}>
          {icon !== undefined && (
            <span aria-hidden="true" className="mt-0.5 flex size-3 shrink-0 items-center justify-center [&>svg]:size-3">{icon}</span>
          )}
          <span className={LABEL_TIP_TEXT_CLASS}>
            {label}
            {detail !== undefined && detail !== '' && (
              <span className="block text-tooltip-muted">{detail}</span>
            )}
          </span>
          {combo !== '' && <TipKeys combo={combo} />}
        </span>
      )}
    </div>,
    document.body,
  );
}
