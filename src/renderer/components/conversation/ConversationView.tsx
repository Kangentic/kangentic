/**
 * Pure, virtualized renderer for a single agent conversation transcript.
 *
 * Renders the structured `TranscriptEntry[]` (agent-agnostic) with dynamic row
 * measurement (turn heights vary, unlike the fixed-row ActivityLog). tool_result
 * entries are folded into their owning tool_use card via `reconcileDisplayRows`
 * (`display-rows.ts`); a tool_result with no owning tool_use in this parse (an
 * orphan, e.g. after a resume) renders as its own standalone row.
 *
 * Stateless with respect to fetching: `useConversationState` fetches, and
 * `ConversationBody` passes the loaded entries down. `reconcileDisplayRows` reuses a previous
 * row's object identity whenever its uuid and content are unchanged, which is
 * what lets `MemoConversationRow`'s default shallow-compare skip re-rendering
 * (and re-parsing markdown) rows a live-poll tick did not actually change.
 *
 * Three things can move the scroll position, coordinated through one bounded
 * rAF "settle loop" (`useScrollSettle`) so they never fight each other:
 *   1. Mount-time initial positioning (`initialPosition` / `scrollToTurnUuid`
 *      already set at open) - the container stays `visibility: hidden` for the
 *      few settle frames so the viewer opens already positioned, no top-flash.
 *   2. A later `scrollToTurnUuid` (search palette, or the in-viewer search bar
 *      via `navigateToUuid`) - centers + flashes the target for 4s.
 *   3. Auto-follow-to-bottom on a live-poll append - suppressed while a settle
 *      loop is active, cancelled itself by any user wheel/pointerdown, and
 *      gated on the user's scroll position already sitting at the tail
 *      (`isAtBottomRef`, mirroring `ConversationScrollbar`'s own "Jump to
 *      latest" pill visibility via the shared `isScrolledToBottom` predicate)
 *      so a message arriving while the user has scrolled up to read earlier
 *      context never yanks them back down.
 */

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { ChevronRight, ChevronDown, Wrench, MessageSquareExclamationPoint, Bot, User, Terminal, Copy, Check, Archive, FileText, LoaderCircle } from 'lucide-react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { MarkdownRenderer } from '../MarkdownRenderer';
import { HeaderActionButton } from '../HeaderActionButton';
import { useKeybinding } from '../../hooks/useKeybinding';
import { ConversationSearchBar, type ConversationSearchBarHandle } from './ConversationSearchBar';
import {
  ConversationScrollbar,
  CONTENT_RIGHT_CLEARANCE_PX,
  ROW_LEFT_INSET_PX,
  type FarSeekOutcome,
  type LogicalScroll,
} from './ConversationScrollbar';
import { reconcileDisplayRows, isSlashCommandRow, speakerGroup, type DisplayRow, type DisplayRowResult } from './display-rows';
import { FAR_FROM_BOTTOM_PX, isScrolledToBottom, logicalAtOffset, offsetAtLogical } from './scrollbar-math';
import { ESTIMATED_ROW_HEIGHT, computeSettleScrollTop, type SettleVirtualItem } from './settle-scroll';
import type { EdgeStatus } from './use-conversation-paging';
import { planApprovalMessage, presentedPlan, renderAssistantBlocksMarkdown } from '../../../shared/conversation/transcript-format';
import { translateText } from '../../i18n/translate';
import { sanitizeTranscriptText } from '../../../shared/terminal/ansi-strip';
import { humanizeModelId } from '../../../shared/agent/model-id';
import { parseFileEditTool, computeLineDiff, diffStats, type FileEdit } from '../../../shared/conversation/tool-diff';
import { formatTime } from '../../lib/datetime';
import { ColumnGlyph } from '../../utils/swimlane-icons';
import { IsolatedIcon } from '../IsolatedBadge';
import type {
  TaskReportColumn,
  TranscriptEntry,
  TranscriptSource,
  TranscriptUnavailableReason,
  TranscriptBlock,
  TranscriptSystemSubtype,
} from '../../../shared/types';

/** Result bodies longer than this are clamped with a "Show all" toggle. */
const RESULT_CLAMP_CHARS = 4000;
const HIGHLIGHT_DURATION_MS = 4000;

/** Height of the loading row at a paged window's edge. */
const EDGE_ROW_PX = 48;
/** How near an edge, in viewports, the next page starts loading. */
const PREFETCH_VIEWPORTS = 2;

/** Where the viewer opens by default (no `scrollToTurnUuid`): the latest
 *  message, or centered on the row matching the terminal's visible
 *  scrollback (see `tui-anchor.ts`). Computed by `useConversationState`. The
 *  start is where Jump to start opens a paged window. */
export type InitialPosition = { kind: 'bottom' } | { kind: 'top' } | { kind: 'uuid'; uuid: string };

/**
 * A paged window's edges and coordinates (`useConversationPaging`). Absent for
 * a conversation the tail holds whole, which renders exactly as it always has.
 */
export interface ConversationViewPaging {
  topEdge: EdgeStatus | null;
  bottomEdge: EdgeStatus | null;
  /** Whether the rendered rows run to the newest message. */
  reachesTail: boolean;
  logicalByUuid: ReadonlyMap<string, number>;
  logicalStart: number;
  logicalEnd: number;
  logicalTotal: number;
  timeAt: (logical: number) => number | null;
  onNearEdge: (edge: 'top' | 'bottom') => void;
  onReaderMove: (uuid: string | null) => void;
  onRetry: (edge: 'top' | 'bottom') => void;
  onJumpToStart: () => void;
  onJumpToLatest: () => void;
  /** Load the page at a logical position in place, under a far scrollbar drag; null drops it. */
  onFarSeek: (logical: number | null) => Promise<FarSeekOutcome>;
}

interface ConversationViewProps {
  entries: ReadonlyArray<TranscriptEntry>;
  degraded: boolean;
  source: TranscriptSource;
  unavailableReason?: TranscriptUnavailableReason;
  /** Agent CLI display name (e.g. "Claude Code") shown as each agent turn's role
   *  pill; falls back to "Agent" when unknown. */
  agentName?: string;
  /** The agent of a session read from Kangentic's saved copy because the agent
   *  deleted its own file, or null when none was: the calm archive banner. */
  archivedAgentName?: string | null;
  /** One-shot: scroll to (and highlight) the row with this uuid, then clear. */
  scrollToTurnUuid: string | null;
  /** Called once the scroll-to signal has been consumed (found or not). */
  onConsumedScroll: () => void;
  /** Whether new turns arriving (a live session's transcript growing) should
   *  smoothly auto-scroll to the bottom. The owning window gates this on the
   *  user NOT focusing or hovering it, so reading an earlier part of the
   *  transcript is never yanked out from under them. */
  autoFollowNewMessages: boolean;
  /** Where to position on first paint, when no `scrollToTurnUuid` wins first. */
  initialPosition: InitialPosition;
  /** Whether the owning window is focused - gates the Mod+F keybinding that
   *  focuses the (always-visible) in-viewer search bar. */
  isFocused: boolean;
  /** The Route dividers among `entries` (`route-slice.ts`), by uuid, each with
   *  the column whose icon it draws. Absent when the window shows no tabs. */
  dividerColumns?: ReadonlyMap<string, TaskReportColumn>;
  /** The Route dividers that draw the Split icon after their name: All's
   *  dividers into a column that ran an isolated session. */
  isolatedDividers?: ReadonlySet<string>;
  /** The search field's placeholder; it names the tab the search covers. */
  searchPlaceholder?: string;
  /** Set when the transcript is larger than the tail: the window pages its history. */
  paging?: ConversationViewPaging;
}

/** Where a settle loop is headed: a row by uuid (found again every tick, so a
 *  page landing above it mid-settle cannot shift it), the top, or the end. */
type SettleTarget = { uuid: string } | 'start' | 'end';

/**
 * Bounded settle loop that drives the scroll container's `scrollTop`
 * DIRECTLY (never through `virtualizer.scrollToIndex`/`scrollToEnd`) until it
 * stabilizes across two ticks (or a tick cap is hit).
 *
 * For `align: 'center' | 'start'`, each tick delegates the actual scrollTop
 * math to `computeSettleScrollTop` (settle-scroll.ts, unit-tested there),
 * which first checks whether the target row is currently among the
 * virtualizer's OWN rendered `getVirtualItems()` - if so, its `start`/`size`
 * are real, measured values (accurate regardless of how far off the row's
 * static `estimatedHeight` heuristic was), and it uses them directly instead
 * of the heuristic. A target far from the current scroll position is not yet
 * rendered on tick 1, so that tick falls back to the heuristic-summed
 * estimate purely to get CLOSE - close enough that the browser's own
 * scrollTop clamping settles near the target's real rows, which the
 * virtualizer then renders, which the NEXT tick picks up via a fresh
 * `virtualItem`. This is what actually fulfills convergence: the heuristic
 * alone never improves across retries (it is static per row), so without
 * this real-measurement readback the loop would just rewrite the same wrong
 * value every tick and call it "stable".
 *
 * This bypasses `@tanstack/virtual-core`'s own scroll-to + reconcile
 * machinery on purpose: that reconcile path schedules its OWN
 * `requestAnimationFrame`-driven correction keyed off asynchronous
 * scroll/resize-observer callbacks, and on a freshly-mounted virtualizer (no
 * prior real measurements yet) that correction can race the browser's own
 * scroll-offset reporting and silently reset `scrollTop` back to 0 - exactly
 * the "opens at the top instead of the bottom" bug this feature exists to
 * fix. A raw, self-computed `scrollTop` write plus a `setTimeout`-based retry
 * (never `requestAnimationFrame`, which is throttled or never fires for a
 * backgrounded / not-yet-visible window) sidesteps that path entirely while
 * still converging on the real, measured position within a few ticks.
 * Cancelled by any user wheel/pointerdown on the scroll container.
 *
 * The target row is found by uuid on every tick (`rowsRef` holds the rows the
 * last commit rendered), so a history page landing above it mid-settle moves
 * the target's index without moving the target. `onIdleRef` runs when a loop
 * ends, so a paged window checks its edges once the view stands still.
 */
function useScrollSettle(
  containerRef: RefObject<HTMLDivElement | null>,
  rowsRef: RefObject<DisplayRow[]>,
  getVirtualItems: () => SettleVirtualItem[],
  onIdleRef: RefObject<(() => void) | null>,
) {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isSettlingRef = useRef(false);

  const cancel = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    isSettlingRef.current = false;
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return undefined;
    const handleUserScroll = () => cancel();
    container.addEventListener('wheel', handleUserScroll, { passive: true });
    container.addEventListener('pointerdown', handleUserScroll);
    return () => {
      container.removeEventListener('wheel', handleUserScroll);
      container.removeEventListener('pointerdown', handleUserScroll);
    };
  }, [containerRef, cancel]);

  // Deliberately NO unmount-cleanup effect calling cancel() here. React
  // StrictMode's development-only double-invoke simulates an unmount+remount
  // of every effect immediately after mount (synchronously, within the same
  // task) - an unmount-cleanup effect here would cancel the settle loop's
  // pending correction tick before it ever fires, permanently leaving the
  // FIRST (imprecise, pre-measurement) position on screen. A genuinely
  // unmounted component already makes this safe without an explicit cancel:
  // React clears `containerRef.current` to null on unmount, and `step()`
  // below bails immediately when the container is gone.
  const settleTo = useCallback(
    (target: SettleTarget, options?: { align?: 'center' | 'start'; onSettled?: () => void; instant?: boolean }) => {
      cancel();
      isSettlingRef.current = true;
      const align = options?.align ?? 'center';
      const MAX_TICKS = 12;
      const TICK_MS = 16;
      const STABLE_TICKS_NEEDED = 2;
      let previousScrollTop: number | null = null;
      let stableTicks = 0;
      let tick = 0;
      const finish = () => {
        isSettlingRef.current = false;
        timerRef.current = null;
        options?.onSettled?.();
        onIdleRef.current?.();
      };

      const step = () => {
        const container = containerRef.current;
        if (!container) return;
        if (target === 'end') {
          // Browsers clamp an over-large scrollTop assignment to the real
          // max automatically, so this always lands exactly at the tail
          // regardless of how precise the estimate is.
          container.scrollTop = container.scrollHeight;
        } else if (target === 'start') {
          container.scrollTop = 0;
        } else {
          const rows = rowsRef.current;
          const index = rows.findIndex((row) => row.uuid === target.uuid);
          if (index < 0) {
            finish();
            return;
          }
          // Prefer the virtualizer's OWN item for this index when available.
          // The item exists from the first tick if the target is already
          // within the render range, but its start/size are only the static
          // estimateSize() substitutes until @tanstack/react-virtual's
          // ResizeObserver actually measures the rendered row (asynchronous,
          // typically ready by the NEXT tick) - at that point start/size flip
          // to real values and this converges to the true position, which the
          // static heuristic alone never would (see this function's doc
          // comment above and computeSettleScrollTop's in settle-scroll.ts).
          const virtualItem = getVirtualItems().find((item) => item.index === index);
          container.scrollTop = computeSettleScrollTop({ align, index, rows, virtualItem, clientHeight: container.clientHeight });
        }
        // Rest on a whole pixel. A box of fractional height clamps the end to a fractional
        // offset (1955.5), and Chromium painted that offset rounded one way on some opens and
        // the other on the rest, so the same transcript sat a device pixel higher or lower from
        // one open to the next (task #1079, the web demo's poster gate). The tail check
        // (isScrolledToBottom) allows the half pixel this leaves below.
        container.scrollTop = Math.floor(container.scrollTop);

        // `instant` (search-result navigation) skips the retry loop entirely:
        // a single synchronous jump, no visible multi-tick correction. This is
        // safe here specifically because it targets an already-mounted,
        // already-measured virtualizer (unlike the mount-time positioning this
        // loop also drives, which genuinely needs the retries - see the loop's
        // own doc comment above).
        if (options?.instant) {
          finish();
          return;
        }

        const currentScrollTop = container.scrollTop;
        if (previousScrollTop !== null && Math.abs(currentScrollTop - previousScrollTop) < 1) {
          stableTicks += 1;
        } else {
          stableTicks = 0;
        }
        previousScrollTop = currentScrollTop;
        tick += 1;
        if (stableTicks >= STABLE_TICKS_NEEDED || tick >= MAX_TICKS) {
          finish();
          return;
        }
        timerRef.current = setTimeout(step, TICK_MS);
      };
      // The first step runs SYNCHRONOUSLY so the target is positioned
      // immediately in the common case; the timer-based retries correct it
      // once the container's real (measured) dimensions have settled.
      step();
    },
    [containerRef, rowsRef, cancel, getVirtualItems, onIdleRef],
  );

  return { settleTo, isSettlingRef };
}

export function ConversationView({
  entries,
  degraded,
  source,
  unavailableReason,
  agentName,
  archivedAgentName,
  scrollToTurnUuid,
  onConsumedScroll,
  autoFollowNewMessages,
  initialPosition,
  isFocused,
  dividerColumns,
  isolatedDividers,
  searchPlaceholder,
  paging,
}: ConversationViewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const searchBarRef = useRef<ConversationSearchBarHandle>(null);
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set());
  const [highlightedUuid, setHighlightedUuid] = useState<string | null>(null);
  // Whether the custom scrollbar rail is currently showing (content
  // overflows the viewport) - reported by ConversationScrollbar so rows can
  // reclaim their extra right-side clearance when there's no rail to clear.
  const [hasScrollbar, setHasScrollbar] = useState(false);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const toggleExpanded = useCallback((key: string) => {
    setExpandedKeys((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  // Reuses row object identity across renders whenever a row's uuid + content
  // are unchanged (see display-rows.ts) - this is what lets MemoConversationRow
  // bail out of re-rendering. Mutating a ref during render to "remember last
  // result" is the same pattern React's own memoization guidance uses; it
  // never schedules a render itself, only caches for the NEXT call.
  const previousRowsRef = useRef<DisplayRow[]>([]);
  const rows = useMemo(() => {
    const next = reconcileDisplayRows(previousRowsRef.current, entries);
    previousRowsRef.current = next;
    return next;
  }, [entries]);

  // What the settle loop and the paging checks read between commits. Declared
  // before the positioning layout effect below, which reads them on mount.
  const rowsRef = useRef<DisplayRow[]>(rows);
  const pagingRef = useRef<ConversationViewPaging | undefined>(paging);
  useLayoutEffect(() => {
    rowsRef.current = rows;
    pagingRef.current = paging;
  });

  const topEdge = paging?.topEdge ?? null;
  const bottomEdge = paging?.bottomEdge ?? null;
  const paddingStart = topEdge ? EDGE_ROW_PX : 0;
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => containerRef.current,
    estimateSize: (index) => rows[index]?.estimatedHeight ?? ESTIMATED_ROW_HEIGHT,
    // Key the virtualizer's measurement cache by the entry's stable uuid, not
    // the default raw index. The live-poll can stitch new rows into the
    // MIDDLE of this array (a session_boundary divider plus a newly-live
    // session's entries), shifting every later row's index - without this,
    // the cache keeps applying an earlier row's already-measured height to
    // whatever new content now sits at that index, which visibly overlaps
    // rendered text until a scroll forces a full remeasure.
    getItemKey: (index) => rows[index].uuid,
    overscan: 8,
    // A paged window's loading rows sit in the padding, so the row under the
    // reader is always a real one.
    paddingStart,
    paddingEnd: bottomEdge ? EDGE_ROW_PX : 0,
    // A paged window grows above the reader: TanStack Virtual's documented chat
    // pattern keeps the row under them in place when a page lands. -1 means the
    // view never counts as at the end, so a card expanding at the bottom does
    // not pin it there. Unset (the defaults) for a conversation held whole.
    anchorTo: paging ? 'end' : undefined,
    scrollEndThreshold: paging ? -1 : undefined,
  });

  const getVirtualItems = useCallback(() => virtualizer.getVirtualItems(), [virtualizer]);
  const settleIdleRef = useRef<(() => void) | null>(null);
  const { settleTo, isSettlingRef } = useScrollSettle(containerRef, rowsRef, getVirtualItems, settleIdleRef);

  // Core navigate-to-turn logic, shared by the scrollToTurnUuid prop effect,
  // the mount-time initial-position effect, and the in-viewer search bar's
  // result-click / prev-next navigation. Mirrors ActivityLog.tsx:188-213.
  const navigateToUuid = useCallback(
    (targetUuid: string, options?: { flash?: boolean; onSettled?: () => void; instant?: boolean }): boolean => {
      const flash = options?.flash ?? true;
      let index = rows.findIndex((row) => row.uuid === targetUuid);
      let expandKey: string | null = null;
      if (index < 0) {
        // The target may be a folded tool_result: scroll to its owning
        // assistant row and auto-expand the card that holds it.
        const target = entries.find((entry) => entry.uuid === targetUuid);
        if (target && target.kind === 'tool_result' && target.toolUseId) {
          const ownerToolUseId = target.toolUseId;
          index = rows.findIndex(
            (row) =>
              row.entry.kind === 'assistant'
              && row.entry.blocks.some(
                (block) => block.type === 'tool_use' && block.id === ownerToolUseId,
              ),
          );
          if (index >= 0) expandKey = ownerToolUseId;
        }
      }
      if (index < 0) return false;

      // A conversation search hit anchors on its matched chunk's FIRST turn,
      // which can be a bare slash-command. Landing on the command instead of
      // the content that actually matched is confusing, so advance past any
      // leading command turns to the first substantive one. Bounded and never
      // targets a folded tool_result redirect (expandKey), which is already
      // the right row.
      if (!expandKey) {
        let skip = 0;
        while (index + 1 < rows.length && isSlashCommandRow(rows[index].entry) && skip < 4) {
          index += 1;
          skip += 1;
        }
      }

      if (expandKey) {
        const key = expandKey;
        setExpandedKeys((previous) => new Set(previous).add(key));
      }
      const targetRowUuid = rows[index].uuid;
      settleTo({ uuid: targetRowUuid }, { align: 'center', onSettled: options?.onSettled, instant: options?.instant });
      if (flash) {
        setHighlightedUuid(targetRowUuid);
        if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = setTimeout(() => {
          highlightTimerRef.current = undefined;
          setHighlightedUuid(null);
        }, HIGHLIGHT_DURATION_MS);
      }
      return true;
    },
    [rows, entries, settleTo],
  );

  // The in-viewer search bar's own navigation (result click / prev / next)
  // always snaps instantly - no multi-tick settle animation. Distinct from
  // navigateToUuid's other callers (mount-time positioning, the search
  // palette's scrollToTurnUuid), which keep the settle loop's retries.
  const navigateToUuidFromSearch = useCallback(
    (targetUuid: string) => navigateToUuid(targetUuid, { flash: true, instant: true }),
    [navigateToUuid],
  );

  // Mod+F focuses the always-visible search bar (it has no open/close state
  // to toggle - see conversation.find's registry comment for the deliberate
  // scope shadow over the board's global Mod+F).
  useKeybinding(
    'conversation.find',
    () => searchBarRef.current?.focus(),
    {
      capture: true,
      enabled: isFocused,
      stopPropagation: true,
      // This window can keep window-layer focus while the keyboard is in the bottom
      // panel's terminal, and there the key belongs to terminal.find.
      when: (event) => !(event.target instanceof Element && event.target.closest('[data-terminal-host]')),
    },
  );

  // Mount-time positioning: applied once on the first render with non-empty
  // rows. Runs in a LAYOUT effect (synchronously after DOM mutation, before
  // the browser paints) and the settle loop's first jump is itself
  // synchronous (see useScrollSettle above), so the very first paint already
  // shows the target position - no separate "hide the container" step is
  // needed to avoid a top-flash. Precedence: an already-set `scrollToTurnUuid`
  // (opened from the search palette) wins, WITH the flash; else
  // `initialPosition` (the TUI-anchor match or bottom), with no flash - a
  // quiet open.
  const hasAppliedInitialPositionRef = useRef(false);
  const initialScrollHandledUuidRef = useRef<string | null>(null);

  useLayoutEffect(() => {
    if (hasAppliedInitialPositionRef.current) return;
    if (rows.length === 0) return;
    hasAppliedInitialPositionRef.current = true;

    if (scrollToTurnUuid) {
      initialScrollHandledUuidRef.current = scrollToTurnUuid;
      const found = navigateToUuid(scrollToTurnUuid, { flash: true });
      onConsumedScroll();
      if (found) return;
    }
    if (initialPosition.kind === 'uuid') {
      const found = navigateToUuid(initialPosition.uuid, { flash: false });
      if (found) return;
    }
    settleTo(initialPosition.kind === 'top' ? 'start' : 'end');
  }, [rows.length, scrollToTurnUuid, initialPosition, navigateToUuid, onConsumedScroll, settleTo]);

  // Post-mount scrollToTurnUuid changes (a search-palette navigate while this
  // window is already open). Skips the value the mount effect already
  // consumed this tick, so the two never double-navigate on open.
  useEffect(() => {
    if (!scrollToTurnUuid) return;
    if (scrollToTurnUuid === initialScrollHandledUuidRef.current) return;
    navigateToUuid(scrollToTurnUuid, { flash: true });
    onConsumedScroll();
  }, [scrollToTurnUuid, navigateToUuid, onConsumedScroll]);

  // Whether the user is at (or within isScrolledToBottom's epsilon of) the
  // scroll tail - kept in a ref, not state, so reading it below never
  // triggers a render of its own. Updated ONLY by real 'scroll' events (plus
  // one synchronous read right when the container first mounts), never
  // recomputed from geometry read after a row has already been appended:
  // a live append grows scrollHeight by the new row's height before scrollTop
  // catches up, so reading post-append geometry would read "not at bottom"
  // on every single append even when the user was genuinely following along.
  const isAtBottomRef = useRef(true);
  const hasRows = rows.length > 0;
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return undefined;
    const updateIsAtBottom = () => {
      isAtBottomRef.current = isScrolledToBottom(container);
    };
    updateIsAtBottom();
    container.addEventListener('scroll', updateIsAtBottom, { passive: true });
    return () => container.removeEventListener('scroll', updateIsAtBottom);
    // Re-attaches only when the container div itself mounts (hasRows crosses
    // the 0 <-> nonzero boundary that swaps in the empty-state div), never on
    // a plain append - see the ref's own comment above for why.
  }, [hasRows]);

  // Auto-follow: while the window isn't focused/hovered, the user is already
  // at the scroll tail, AND no settle loop is active, smoothly scroll to the
  // bottom whenever the live-refresh poll grows the transcript, so the newest
  // turn stays in view. Tracks the previous row count in a ref rather than
  // state so this never fires on the initial load (previousCount starts
  // null) - only on a genuine append after the view is already showing
  // something.
  //
  // A paged window keys on the newest row instead of the count: a page landing
  // above the reader grows the count too, and must never pull them down.
  const pagingActive = !!paging;
  const tailUuid = paging?.reachesTail && rows.length > 0 ? rows[rows.length - 1].uuid : null;
  const previousRowCountRef = useRef<number | null>(null);
  const previousTailUuidRef = useRef<string | null>(null);
  useEffect(() => {
    const previousCount = previousRowCountRef.current;
    const previousTailUuid = previousTailUuidRef.current;
    previousRowCountRef.current = rows.length;
    previousTailUuidRef.current = tailUuid;
    if (previousCount === null) return;
    const appended = pagingActive
      ? previousTailUuid !== null && tailUuid !== null && tailUuid !== previousTailUuid
      : rows.length > previousCount;
    if (!appended) return;
    if (!autoFollowNewMessages) return;
    if (!isAtBottomRef.current) return;
    if (isSettlingRef.current) return;
    virtualizer.scrollToEnd({ behavior: 'smooth' });
  }, [rows.length, tailUuid, pagingActive, autoFollowNewMessages, virtualizer, isSettlingRef]);

  // A paged window: report the row under the reader, and ask for the next page
  // once an edge is within two viewports. Never while a settle loop is moving
  // the view; it checks again when the loop ends.
  const checkPaging = useCallback(() => {
    const container = containerRef.current;
    const current = pagingRef.current;
    if (!container || !current || isSettlingRef.current) return;
    const viewport = container.clientHeight;
    if (viewport <= 0) return;
    const item = virtualizer.getVirtualItemForOffset(container.scrollTop + 1);
    current.onReaderMove(item ? rowsRef.current[item.index]?.uuid ?? null : null);
    if (current.topEdge === 'loading' && container.scrollTop < PREFETCH_VIEWPORTS * viewport) {
      current.onNearEdge('top');
    }
    const below = container.scrollHeight - container.scrollTop - viewport;
    if (current.bottomEdge === 'loading' && below < PREFETCH_VIEWPORTS * viewport) {
      current.onNearEdge('bottom');
    }
  }, [virtualizer, isSettlingRef]);
  useLayoutEffect(() => {
    settleIdleRef.current = checkPaging;
  });
  useEffect(() => {
    const container = containerRef.current;
    if (!container || !pagingActive) return undefined;
    let frame: number | null = null;
    const handleScroll = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        checkPaging();
      });
    };
    container.addEventListener('scroll', handleScroll, { passive: true });
    return () => {
      container.removeEventListener('scroll', handleScroll);
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [hasRows, pagingActive, checkPaging]);
  // A page that landed, or an edge that changed, may leave the reader still
  // near an edge: check again without waiting for a scroll.
  useEffect(() => {
    checkPaging();
  }, [rows, topEdge, bottomEdge, checkPaging]);

  // The top loading row lives in the padding, and the padding shrinks without
  // a row changing when an empty page reaches the start. TanStack Virtual
  // anchors only on a change of rows, so hold the content in place by hand.
  const firstRowUuid = rows.length > 0 ? rows[0].uuid : null;
  const previousTopRef = useRef({ paddingStart, firstRowUuid });
  useLayoutEffect(() => {
    const previous = previousTopRef.current;
    previousTopRef.current = { paddingStart, firstRowUuid };
    if (previous.firstRowUuid !== firstRowUuid || previous.paddingStart === paddingStart) return;
    const container = containerRef.current;
    if (container) container.scrollTop += paddingStart - previous.paddingStart;
  }, [paddingStart, firstRowUuid]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    };
  }, []);

  // A selection spanning multiple rendered blocks (headings, paragraphs, list
  // items) gets the browser's default plain-text serialization, which inserts
  // a blank line at each block boundary crossed - often leaving 1-2 trailing
  // blank lines when the selection ends mid-block. Collapse runs of 3+
  // newlines to a plain paragraph break and trim the ends so a multi-block
  // selection still pastes clean, matching the copy button's tidiness.
  const handleSelectionCopy = useCallback((event: React.ClipboardEvent<HTMLDivElement>) => {
    const text = window.getSelection()?.toString() ?? '';
    if (!text) return;
    event.preventDefault();
    event.clipboardData.setData('text/plain', text.replace(/\n{3,}/g, '\n\n').trim());
  }, []);

  // "Jump to latest" pill: near the tail, a smooth scroll reads as a natural
  // continuation; far away, smooth-scrolling the whole distance takes an
  // uncomfortably long time, so snap instantly instead. A paged window that
  // does not reach the newest message drops its pages and opens at the tail.
  const handleJumpToLatest = useCallback(() => {
    const current = pagingRef.current;
    if (current && !current.reachesTail) {
      current.onJumpToLatest();
      return;
    }
    const container = containerRef.current;
    const totalSize = virtualizer.getTotalSize();
    const distanceFromBottom = container ? totalSize - (container.scrollTop + container.clientHeight) : 0;
    virtualizer.scrollToEnd({ behavior: distanceFromBottom > FAR_FROM_BOTTOM_PX ? 'auto' : 'smooth' });
  }, [virtualizer]);

  // The scrollbar's whole-transcript coordinate: each row's logical position,
  // non-decreasing (a Route divider takes the row before it), mapped to and
  // from pixels through the virtualizer's own measurements.
  const logicalByUuid = paging?.logicalByUuid ?? null;
  const logicalStart = paging?.logicalStart ?? 0;
  const logicalEnd = paging?.logicalEnd ?? 0;
  const logicalTotal = paging?.logicalTotal ?? 0;
  const pagingTimeAt = paging?.timeAt;
  const onFarSeek = paging?.onFarSeek;
  const rowLogical = useMemo(() => {
    if (!logicalByUuid) return null;
    const values = new Array<number>(rows.length);
    let previous = logicalStart;
    for (let index = 0; index < rows.length; index += 1) {
      previous = Math.max(previous, logicalByUuid.get(rows[index].uuid) ?? previous);
      values[index] = previous;
    }
    return values;
  }, [logicalByUuid, logicalStart, rows]);
  const logicalScroll = useMemo((): LogicalScroll | null => {
    if (!rowLogical || !pagingTimeAt || !onFarSeek) return null;
    const itemAt = (index: number) => virtualizer.measurementsCache[index];
    return {
      total: logicalTotal,
      atOffset: (offset) => logicalAtOffset({
        offset, rowLogical, itemAt, itemForOffset: (value) => virtualizer.getVirtualItemForOffset(value), logicalEnd,
      }),
      offsetAt: (logical) => offsetAtLogical({
        logical, rowLogical, itemAt, logicalEnd,
        startLoaded: topEdge === null, endLoaded: bottomEdge === null,
        maxOffset: Math.max(0, virtualizer.getTotalSize() - (containerRef.current?.clientHeight ?? 0)),
      }),
      timeAt: pagingTimeAt,
      onFarSeek,
    };
  }, [rowLogical, pagingTimeAt, onFarSeek, virtualizer, logicalTotal, logicalEnd, topEdge, bottomEdge]);

  // source === 'none': no content at all. Explain why per unavailable reason.
  if (source === 'none') {
    return (
      <div
        className="flex-1 min-h-0 flex items-center justify-center px-6 text-center"
        data-testid="conversation-empty"
      >
        <p className="text-sm text-fg-muted max-w-md">{emptyReasonText(unavailableReason)}</p>
      </div>
    );
  }

  const virtualItems = virtualizer.getVirtualItems();
  const totalSize = virtualizer.getTotalSize();

  return (
    <div
      className="flex-1 min-h-0 flex flex-col overflow-hidden"
      data-testid="conversation-view"
      onCopy={handleSelectionCopy}
    >
      {degraded && (
        <div
          className="flex items-center gap-2 px-4 py-2 text-xs text-amber-300 bg-amber-500/10 border-b border-amber-500/20"
          data-testid="conversation-degraded-banner"
        >
          <MessageSquareExclamationPoint size={14} className="flex-shrink-0" />
          <span><Trans>Original transcript file is gone - showing indexed text.</Trans></span>
        </div>
      )}
      {!degraded && archivedAgentName && (
        // Calm, not a warning: an archived read renders exactly like a live
        // one. It says why a resume started a new conversation.
        <div
          className="flex items-center gap-2 px-4 py-2 text-xs text-fg-muted bg-surface-raised border-b border-edge"
          data-testid="conversation-archive-banner"
        >
          <Archive size={14} className="flex-shrink-0" />
          <span><Trans>{archivedAgentName} deleted the original file. Showing Kangentic's saved copy.</Trans></span>
        </div>
      )}
      <ConversationSearchBar ref={searchBarRef} rows={rows} onNavigate={navigateToUuidFromSearch} placeholder={searchPlaceholder} />
      {rows.length === 0 ? (
        <div className="flex-1 min-h-0 flex items-center justify-center text-sm text-fg-muted">
          <Trans>This conversation has no messages yet.</Trans>
        </div>
      ) : (
        <div className="relative flex-1 min-h-0">
        <div
          ref={containerRef}
          className="conversation-scroll-hide-native h-full overflow-y-auto"
          data-testid="conversation-scroll-container"
        >
          <div style={{ height: totalSize, position: 'relative', width: '100%' }}>
            {paging && topEdge && (
              <EdgeRow edge="top" status={topEdge} top={0} onRetry={paging.onRetry} onJumpToStart={paging.onJumpToStart} />
            )}
            {paging && bottomEdge && (
              <EdgeRow edge="bottom" status={bottomEdge} top={totalSize - EDGE_ROW_PX} onRetry={paging.onRetry} />
            )}
            {virtualItems.map((virtualRow) => {
              const row = rows[virtualRow.index];
              const isHighlighted = highlightedUuid === row.uuid;
              // Each message is a discrete rounded box, filled AND bordered in a
              // theme-adaptive role color (accent for you, neutral for the agent),
              // separated by small gaps. Gaps use padding (not margin) so the
              // virtualizer measures heights correctly. System entries render as a
              // plain divider, no box.
              const speaker = speakerGroup(row.entry);
              const isSystem = speaker === 'system';
              const boxClass = speaker === 'user'
                ? 'border-accent/40 bg-accent/10'
                : 'border-edge bg-fg/[0.05]';
              // 12px on the left; 6px top/bottom per row so adjacent rows sum to a
              // 12px gap, with the first/last rows getting the full 12px so the top
              // and bottom edges match that rhythm. The right side is handled
              // separately (see rowStyle below) - it must clear the overlaid
              // scrollbar rail, not just match the left inset.
              // A paged window's edge row stands in for the full gap, so a row
              // keeps its own padding when a page lands above or below it.
              const gapClass = `pl-3 ${virtualRow.index === 0 && !topEdge ? 'pt-3' : 'pt-1.5'} ${
                virtualRow.index === rows.length - 1 && !bottomEdge ? 'pb-3' : 'pb-1.5'
              }`;
              // Right padding clears the overlaid scrollbar rail with the same
              // visual gap the thumb keeps from the window's own right edge, so
              // the thumb reads as evenly inset from the message content on one
              // side and the window edge on the other (see
              // CONTENT_RIGHT_CLEARANCE_PX's doc comment in ConversationScrollbar).
              // When there's no rail (content doesn't overflow), that extra
              // clearance is reclaimed back down to the plain left-matching inset.
              const rowStyle = { paddingRight: hasScrollbar ? CONTENT_RIGHT_CLEARANCE_PX : ROW_LEFT_INSET_PX };
              return (
                <div
                  key={row.uuid}
                  data-index={virtualRow.index}
                  data-turn-uuid={row.uuid}
                  ref={virtualizer.measureElement}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${virtualRow.start}px)`,
                  }}
                >
                  {isSystem ? (
                    <div className={gapClass} style={rowStyle} data-testid="conversation-row-gap">
                      <MemoConversationRow
                        row={row}
                        agentName={agentName}
                        expandedKeys={expandedKeys}
                        toggleExpanded={toggleExpanded}
                        dividerColumn={dividerColumns?.get(row.uuid)}
                        dividerIsolated={isolatedDividers?.has(row.uuid) ?? false}
                      />
                    </div>
                  ) : (
                    <div className={gapClass} style={rowStyle} data-testid="conversation-row-gap">
                      <div
                        data-highlighted={isHighlighted ? 'true' : undefined}
                        className={`group/message rounded-lg border px-3 py-2 transition-colors duration-700 ${
                          isHighlighted ? 'border-amber-400/60 bg-amber-400/10' : boxClass
                        }`}
                      >
                        <MemoConversationRow
                          row={row}
                          agentName={agentName}
                          expandedKeys={expandedKeys}
                          toggleExpanded={toggleExpanded}
                        />
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
        <ConversationScrollbar
          containerRef={containerRef}
          rows={rows}
          onJumpToLatest={handleJumpToLatest}
          onShowRailChange={setHasScrollbar}
          logical={logicalScroll}
          windowReachesTail={paging ? paging.reachesTail : true}
        />
        </div>
      )}
    </div>
  );
}

/**
 * The row at a paged window's edge, in the virtualizer's padding: the next
 * page is loading there, or it failed and can be tried again. The top one also
 * offers Jump to start.
 */
function EdgeRow({ edge, status, top, onRetry, onJumpToStart }: {
  edge: 'top' | 'bottom';
  status: EdgeStatus;
  top: number;
  onRetry: (edge: 'top' | 'bottom') => void;
  onJumpToStart?: () => void;
}) {
  const { t } = useLingui();
  const failed = status === 'error';
  let label: string;
  if (edge === 'top') label = failed ? t`Couldn't load earlier messages` : t`Loading earlier messages`;
  else label = failed ? t`Couldn't load later messages` : t`Loading later messages`;
  return (
    <div
      className="absolute left-0 flex w-full items-center justify-center gap-2 text-xs text-fg-muted"
      style={{ top, height: EDGE_ROW_PX }}
      data-testid={`conversation-edge-${edge}`}
      data-status={status}
    >
      {!failed && <LoaderCircle size={13} className="animate-spin" />}
      <span>{label}</span>
      {failed && (
        <button
          type="button"
          onClick={() => onRetry(edge)}
          className="text-accent hover:underline"
          data-testid={`conversation-edge-${edge}-retry`}
        >
          <Trans context="Action">Retry</Trans>
        </button>
      )}
      {!failed && onJumpToStart && (
        <button
          type="button"
          onClick={onJumpToStart}
          className="text-accent hover:underline"
          data-testid="conversation-edge-jump-to-start"
        >
          <Trans>Jump to start</Trans>
        </button>
      )}
    </div>
  );
}

function emptyReasonText(reason: TranscriptUnavailableReason | undefined): string {
  switch (reason) {
    case 'unsupported_agent':
      return i18n._(msg`Structured transcripts aren't available for this agent.`);
    case 'no_agent_session_id':
      return i18n._(msg`This session's history hasn't been written yet.`);
    case 'file_missing':
      return i18n._(msg`The transcript file no longer exists.`);
    default:
      return i18n._(msg`No conversation is available for this session.`);
  }
}

/* ── Per-kind rows ── */

interface ConversationRowProps {
  row: DisplayRow;
  agentName?: string;
  expandedKeys: Set<string>;
  toggleExpanded: (key: string) => void;
  /** Set for a Route divider: the column whose icon it draws. The same object
   *  for the same divider on every render, so the memo still holds. */
  dividerColumn?: TaskReportColumn;
  /** The Route divider leads into a column that ran an isolated session. */
  dividerIsolated?: boolean;
}

function ConversationRow({ row, agentName, expandedKeys, toggleExpanded, dividerColumn, dividerIsolated = false }: ConversationRowProps) {
  const { entry, results } = row;
  if (entry.kind === 'user') return <UserRow text={entry.text} ts={entry.ts} />;
  if (entry.kind === 'system') {
    if (dividerColumn) return <RouteDividerRow column={dividerColumn} text={entry.text} isolated={dividerIsolated} />;
    return <SystemRow subtype={entry.subtype} text={entry.text} />;
  }
  if (entry.kind === 'tool_result') return <OrphanToolResultRow entry={entry} expandedKeys={expandedKeys} toggleExpanded={toggleExpanded} />;
  return (
    <AssistantRow
      model={entry.model}
      blocks={entry.blocks}
      uuid={entry.uuid}
      // A stitched task-level view stamps each entry with the agent of the
      // session it came from (entry.agentName); the component-level prop only
      // describes the latest session, so it's the fallback for an ordinary
      // single-session transcript where entries don't carry their own.
      agentName={entry.agentName ?? agentName}
      ts={entry.ts}
      resultsByUseId={results}
      expandedKeys={expandedKeys}
      toggleExpanded={toggleExpanded}
    />
  );
}

/**
 * Memoized row. `useVirtualizer` re-renders the whole list on every scroll
 * frame; without this, each visible row re-runs its body (markdown sanitize,
 * the eager copy-text serialization, JSX construction) on every frame - the
 * jank that shows up on long transcripts. All four props are referentially
 * stable while scrolling AND while a live-poll tick does not touch this
 * particular row: `row` is reused by `reconcileDisplayRows` whenever its uuid
 * and content (including its OWN folded tool results) are unchanged, and
 * `expandedKeys` only changes on a toggle. So the default shallow compare
 * bails the entire subtree out of both scroll re-renders and poll re-renders
 * for every row a tick did not actually change. `isHighlighted` deliberately
 * lives on the OUTER box, not here, so a highlight flash never busts this memo.
 */
const MemoConversationRow = memo(ConversationRow);

/** The speaker badge (accent for you, neutral for the agent / tool), with the
 *  agent's friendly model name beside it. Rendered inside a MessageHeader. */
function RoleBadge({
  icon,
  label,
  tone = 'neutral',
  model,
}: {
  icon: ReactNode;
  label: string;
  tone?: 'accent' | 'neutral';
  model?: string;
}) {
  const friendlyModel = model ? humanizeModelId(model) ?? model : null;
  return (
    <>
      <span
        className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold ${
          tone === 'accent'
            ? 'border-accent/30 bg-accent/15 text-accent'
            : 'border-edge/60 bg-surface-hover/60 text-fg-muted'
        }`}
      >
        {icon}
        {label}
      </span>
      {friendlyModel && <span className="text-[11px] text-fg-muted">{friendlyModel}</span>}
    </>
  );
}

/** Per-message header row: the (optional) speaker badge, the message timestamp,
 *  and a hover-revealed copy button for that message's own contents. */
function MessageHeader({ badge, ts, copyText }: { badge?: ReactNode; ts: number; copyText: string }) {
  return (
    <div className="mb-2 flex items-center gap-2">
      {badge}
      {ts > 0 && <span className="text-[11px] text-fg-disabled whitespace-nowrap">{formatTime(ts)}</span>}
      <div className="flex-1" />
      {copyText.length > 0 && <CopyIconButton text={copyText} />}
    </div>
  );
}

/** Shared copy-with-confirmation behavior for the message and tool-call copy
 *  buttons: writes to the clipboard, flips to a check for 1.5s on success. */
function useCopyFeedback(text: string): { copied: boolean; handleCopy: () => void } {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const handleCopy = useCallback(() => {
    void navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopied(true);
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setCopied(false), 1500);
      })
      // report-ok: the OS denied the clipboard write, and the button does not flip to its check.
      .catch(() => undefined);
  }, [text]);
  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);
  return { copied, handleCopy };
}

/** HeaderActionButton takes an icon COMPONENT, not a pre-rendered element, so
 *  the brief "copied" confirmation (green check) is its own tiny component
 *  rather than an inline conditional element (mirrors ConversationWindow's
 *  title-bar copy button). */
function MessageCopiedCheckIcon({ size }: { size?: number }) {
  return <Check size={size} className="text-green-400" />;
}

/** Copy button that reveals on message hover (or keyboard focus) and copies
 *  that message's text, flipping to a check for brief confirmation. Reuses
 *  the shared HeaderActionButton (size="small") so it carries the exact same
 *  colors/contrast as the title-bar action buttons instead of a bespoke,
 *  fainter treatment. */
function CopyIconButton({ text }: { text: string }) {
  const { t } = useLingui();
  const { copied, handleCopy } = useCopyFeedback(text);
  return (
    <HeaderActionButton
      icon={copied ? MessageCopiedCheckIcon : Copy}
      onClick={handleCopy}
      size="small"
      tip={t`Copy message`}
      testId="conversation-message-copy"
      // HeaderActionButton's rest background (bg-surface-hover/50) barely
      // differs from a message row's own background (bg-surface-hover/30),
      // so it nearly disappears here even though the title bar (against
      // bg-surface-raised) contrasts fine. A visible border reads regardless
      // of background blending, so add one just for this placement.
      className="!border-edge/60 opacity-0 group-hover/message:opacity-100 focus-visible:opacity-100"
    />
  );
}

function UserRow({ text, ts }: { text: string; ts: number }) {
  const { t } = useLingui();
  const clean = sanitizeTranscriptText(text);
  return (
    <div data-testid="conversation-row-user">
      <MessageHeader
        badge={<RoleBadge icon={<User size={12} />} label={t`You`} tone="accent" />}
        ts={ts}
        copyText={clean}
      />
      <div className="text-sm text-fg">
        <MarkdownRenderer content={clean} />
      </div>
    </div>
  );
}

function SystemRow({
  subtype,
  text,
}: {
  subtype: TranscriptSystemSubtype;
  text: string;
}) {
  const { t } = useLingui();
  const clean = sanitizeTranscriptText(text).trim();
  const commandText = clean;
  const aiderStartTime = /^Aider chat started at (.+)$/.exec(clean)?.[1];
  // A session divider's text is English where the transcript is read, because agents read it too.
  // Its few fixed wordings are translated here, and a Route divider's arrives translated.
  const boundaryText =
    clean === 'New session'
      ? t`New session`
      : clean === 'Resumed session'
        ? t`Resumed session`
        : clean === 'Session resumed'
          ? t`Session resumed`
          : aiderStartTime
            ? t`Aider chat started at ${aiderStartTime}`
            : clean;
  const label =
    subtype === 'compaction'
      ? t`Conversation compacted`
      : subtype === 'command'
        ? t`[command] ${commandText}`
        // session_boundary and truncated both carry ready-to-display text, unlike the
        // other subtypes whose text is raw payload behind a canned label.
        : subtype === 'session_boundary' || subtype === 'truncated'
          ? boundaryText
          : t`Command output`;
  return (
    <div className="flex items-center gap-3 py-1 text-fg-disabled" data-testid="conversation-row-system">
      <div className="flex-1 h-px bg-edge/50" />
      <span className="text-[11px] uppercase tracking-wider whitespace-nowrap">{label}</span>
      <div className="flex-1 h-px bg-edge/50" />
    </div>
  );
}

/**
 * A Route divider (`route-slice.ts`): where a column's turns begin in All, or
 * where one stay begins in a column's tab. The column's icon in its own color
 * ties the line to its tab and its Route pill, and the label is a step
 * brighter than a session divider, since it is what a reader scans for. A
 * move into a column that ran an isolated session ends in the Split icon, in
 * the line's own tone.
 */
function RouteDividerRow({ column, text, isolated }: { column: TaskReportColumn; text: string; isolated: boolean }) {
  return (
    <div className="flex items-center gap-3 py-1 text-fg-faint" data-testid="conversation-row-route-divider">
      <div className="flex-1 h-px bg-edge/70" />
      <span className="inline-flex items-center gap-2 text-[11px] uppercase tracking-wider whitespace-nowrap">
        <ColumnGlyph column={column} size={12} color={column.color} />
        {text}
        {isolated && <IsolatedIcon size={11} explained inheritTone />}
      </span>
      <div className="flex-1 h-px bg-edge/70" />
    </div>
  );
}

interface AssistantRowProps {
  model?: string;
  blocks: TranscriptBlock[];
  uuid: string;
  /** Agent CLI display name for the role pill; falls back to "Agent". */
  agentName?: string;
  ts: number;
  resultsByUseId: Map<string, DisplayRowResult>;
  expandedKeys: Set<string>;
  toggleExpanded: (key: string) => void;
}

function AssistantRow({ model, blocks, uuid, agentName, ts, resultsByUseId, expandedKeys, toggleExpanded }: AssistantRowProps) {
  const { t } = useLingui();
  // The copy button needs this turn's full markdown, but serializing every
  // block (plus its tool results) is not free - memoize it so it is built once
  // per turn, not eagerly on every render.
  const copyText = useMemo(() => renderAssistantBlocksMarkdown(blocks, resultsByUseId), [blocks, resultsByUseId]);
  // Every turn shows its own badge (agent name + model) and timestamp - a
  // tool-calling stretch is exactly where knowing which agent/model ran each
  // step (without scrolling back to find the last header) matters most.
  return (
    <div data-testid="conversation-row-assistant">
      <MessageHeader
        badge={<RoleBadge icon={<Bot size={12} />} label={agentName || t`Agent`} model={model} />}
        ts={ts}
        copyText={copyText}
      />
      <div className="space-y-2">
        {blocks.map((block, index) => {
          if (block.type === 'text') {
            return (
              <div key={`text-${index}`} className="text-sm text-fg-secondary">
                <MarkdownRenderer content={sanitizeTranscriptText(block.text)} />
              </div>
            );
          }
          // activity-state-ok: this is TranscriptBlock.type, not an ActivityState bucket.
          if (block.type === 'thinking') {
            const key = `${uuid}:think:${index}`;
            return (
              <ThinkingBlock
                key={key}
                text={block.text}
                expanded={expandedKeys.has(key)}
                onToggle={() => toggleExpanded(key)}
              />
            );
          }
          // A presented plan reads as the plan, not as its tool's JSON. Open by
          // default, so its key records a collapse rather than an expand.
          const toolResult = resultsByUseId.get(block.id) ?? null;
          const plan = presentedPlan(block.input, toolResult);
          if (plan) {
            const collapseKey = `${block.id}:collapsed`;
            return (
              <PlanCard
                key={`plan-${block.id}`}
                plan={plan.plan}
                result={toolResult}
                expanded={!expandedKeys.has(collapseKey)}
                onToggle={() => toggleExpanded(collapseKey)}
              />
            );
          }
          // tool_use
          return (
            <ToolCallCard
              key={`tool-${block.id}`}
              name={block.name}
              input={block.input}
              result={toolResult}
              expanded={expandedKeys.has(block.id)}
              onToggle={() => toggleExpanded(block.id)}
            />
          );
        })}
      </div>
    </div>
  );
}

function ThinkingBlock({ text, expanded, onToggle }: { text: string; expanded: boolean; onToggle: () => void }) {
  return (
    <div className="rounded bg-surface-hover/30 px-2 py-1" data-testid="conversation-thinking">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        className="flex items-center gap-1 text-xs text-fg-disabled hover:text-fg-muted transition-colors"
        data-testid="conversation-thinking-toggle"
      >
        {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <Trans>Thinking</Trans>
      </button>
      {expanded && (
        <div className="mt-1 text-xs text-fg-muted whitespace-pre-wrap font-mono">
          {sanitizeTranscriptText(text).trim()}
        </div>
      )}
    </div>
  );
}

/**
 * A plan the agent presented, rendered as markdown and tagged with who approved
 * it (the transcript's own record, `DisplayRowResult.approval`). No tag while the
 * plan waits, or where the transcript does not say.
 */
function PlanCard({ plan, result, expanded, onToggle }: {
  plan: string;
  result: DisplayRowResult | null;
  expanded: boolean;
  onToggle: () => void;
}) {
  return (
    <div className="rounded border border-edge/60 bg-surface-hover/30" data-testid="conversation-plan-card">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        className="flex w-full items-center gap-2 px-2 py-1.5 text-left text-xs"
        data-testid="conversation-plan-toggle"
      >
        {expanded ? <ChevronDown size={13} className="flex-shrink-0 text-fg-muted" /> : <ChevronRight size={13} className="flex-shrink-0 text-fg-muted" />}
        <FileText size={13} className="flex-shrink-0 text-fg-muted" />
        <span className="text-[13px] font-semibold text-fg"><Trans>Plan</Trans></span>
        {result?.approval && (
          <span className="rounded-full bg-surface-raised px-1.5 py-0.5 text-[11px] font-medium text-fg-secondary" data-testid="conversation-plan-approval">
            {translateText(planApprovalMessage(result.approval))}
          </span>
        )}
        {result?.ts !== undefined && <span className="ml-auto flex-shrink-0 text-fg-muted">{formatTime(result.ts)}</span>}
      </button>
      {expanded && (
        <div className="pb-2.5 pl-[30px] pr-3.5 text-sm text-fg-secondary" data-testid="conversation-plan-body">
          <MarkdownRenderer content={sanitizeTranscriptText(plan)} />
        </div>
      )}
    </div>
  );
}

interface ToolCallCardProps {
  name: string;
  input: unknown;
  result: DisplayRowResult | null;
  expanded: boolean;
  onToggle: () => void;
}

function ToolCallCard({ name, input, result, expanded, onToggle }: ToolCallCardProps) {
  const [showFullResult, setShowFullResult] = useState(false);
  // File-editing tools (Edit/MultiEdit/Write) render as a Claude-Code-style diff
  // rather than raw JSON; everything else keeps the input/result JSON view.
  const fileEdit = useMemo(() => parseFileEditTool(input), [input]);
  const stats = useMemo(() => (fileEdit ? diffStats(fileEdit.hunks) : null), [fileEdit]);
  const summary = fileEdit ? basename(fileEdit.filePath) : summarizeInput(input);
  const resultContent = result ? sanitizeTranscriptText(result.content) : '';
  const resultLength = resultContent.length;
  const isClamped = resultContent.length > RESULT_CLAMP_CHARS;
  const shownResult = isClamped && !showFullResult ? resultContent.slice(0, RESULT_CLAMP_CHARS) : resultContent;

  return (
    <div
      className={`rounded border text-xs ${
        result?.isError ? 'border-red-500/40 bg-red-500/5' : 'border-edge/60 bg-surface-hover/30'
      }`}
      data-testid="conversation-tool-card"
    >
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        className="flex w-full items-center gap-2 px-2 py-1.5 text-left"
        data-testid="conversation-tool-toggle"
      >
        {expanded ? <ChevronDown size={13} className="flex-shrink-0 text-fg-muted" /> : <ChevronRight size={13} className="flex-shrink-0 text-fg-muted" />}
        <Wrench size={12} className="flex-shrink-0 text-fg-muted" />
        <span className="font-mono font-medium text-fg-secondary flex-shrink-0">{name}</span>
        <span className="text-fg-disabled truncate min-w-0">{summary}</span>
        {(stats || result?.isError) && (
          <span className="ml-auto flex flex-shrink-0 items-center gap-2 text-[11px] font-mono">
            {stats && stats.added > 0 && <span className="text-green-400">+{stats.added}</span>}
            {stats && stats.removed > 0 && <span className="text-red-400">-{stats.removed}</span>}
            {result?.isError && <span className="text-red-400"><Trans>error</Trans></span>}
          </span>
        )}
      </button>
      {expanded && (
        <div className="px-2 pb-2 space-y-2">
          {fileEdit ? (
            <DiffView fileEdit={fileEdit} />
          ) : (
            <div>
              <div className="text-[11px] uppercase tracking-wider text-fg-disabled mb-0.5"><Trans>Input</Trans></div>
              <pre className="text-xs text-fg-muted whitespace-pre-wrap break-words bg-surface-inset/40 rounded p-2 overflow-x-auto">
                {prettyJson(input)}
              </pre>
            </div>
          )}
          {/* A file edit's success result is just a verbose "updated successfully"
              blurb the agent emits, redundant with the diff - hide it and only
              surface a result when it is an error (or a non-edit tool). */}
          {result && (!fileEdit || result.isError) && (
            <div>
              <div className={`text-[11px] uppercase tracking-wider mb-0.5 ${result.isError ? 'text-red-400' : 'text-fg-disabled'}`}>
                {result.isError ? <Trans>Error</Trans> : <Trans>Result</Trans>}
              </div>
              <pre
                className={`text-xs whitespace-pre-wrap break-words rounded p-2 overflow-x-auto ${
                  result.isError ? 'text-red-300 bg-red-500/5' : 'text-fg-muted bg-surface-inset/40'
                }`}
              >
                {shownResult}
              </pre>
              {isClamped && (
                <button
                  type="button"
                  onClick={() => setShowFullResult((previous) => !previous)}
                  className="mt-1 text-[11px] text-accent hover:underline"
                  data-testid="conversation-tool-show-all"
                >
                  {showFullResult
                    ? <Trans>Show less</Trans>
                    : <Plural value={resultLength} one="Show all (# char)" other="Show all (# chars)" />}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Renders a file edit as a colorized line diff, one block per hunk. Lossless:
 *  the add/remove lines come straight from the tool's old/new strings. */
function DiffView({ fileEdit }: { fileEdit: FileEdit }) {
  return (
    <div className="space-y-2" data-testid="conversation-diff">
      {fileEdit.hunks.map((hunk, hunkIndex) => {
        const lines = computeLineDiff(hunk.oldText, hunk.newText);
        return (
          <div
            key={hunkIndex}
            className="overflow-x-auto rounded bg-surface-inset/40 py-1 font-mono text-xs leading-relaxed"
          >
            {lines.map((line, lineIndex) => (
              <div
                key={lineIndex}
                className={`whitespace-pre px-2 ${
                  line.type === 'add'
                    ? 'bg-green-500/15 text-green-300'
                    : line.type === 'remove'
                      ? 'bg-red-500/15 text-red-300'
                      : 'text-fg-muted'
                }`}
              >
                <span className="select-none opacity-50">
                  {line.type === 'add' ? '+ ' : line.type === 'remove' ? '- ' : '  '}
                </span>
                {line.text.length > 0 ? line.text : ' '}
              </div>
            ))}
          </div>
        );
      })}
    </div>
  );
}

function OrphanToolResultRow({
  entry,
  expandedKeys,
  toggleExpanded,
}: {
  entry: Extract<TranscriptEntry, { kind: 'tool_result' }>;
  expandedKeys: Set<string>;
  toggleExpanded: (key: string) => void;
}) {
  const { t } = useLingui();
  const key = `orphan:${entry.uuid}`;
  const expanded = expandedKeys.has(key);
  const content = sanitizeTranscriptText(entry.content);
  return (
    <div data-testid="conversation-row-tool-result">
      <MessageHeader
        badge={<RoleBadge icon={<Terminal size={12} />} label={t`Tool result`} />}
        ts={entry.ts}
        copyText={content}
      />
      <div
        className={`rounded border text-xs ${
          entry.isError ? 'border-red-500/40 bg-red-500/5' : 'border-edge/60 bg-surface-hover/30'
        }`}
      >
        <button
          type="button"
          onClick={() => toggleExpanded(key)}
          aria-expanded={expanded}
          className="flex w-full items-center gap-2 px-2 py-1.5 text-left"
        >
          {expanded ? <ChevronDown size={13} className="flex-shrink-0 text-fg-muted" /> : <ChevronRight size={13} className="flex-shrink-0 text-fg-muted" />}
          <span className="text-fg-disabled truncate min-w-0">{content.slice(0, 120)}</span>
        </button>
        {expanded && (
          <pre className="px-2 pb-2 text-xs text-fg-muted whitespace-pre-wrap break-words overflow-x-auto">
            {content.length > RESULT_CLAMP_CHARS ? content.slice(0, RESULT_CLAMP_CHARS) : content}
          </pre>
        )}
      </div>
    </div>
  );
}

/* ── Helpers ── */

/** Last path segment of a file path, for a compact tool-card summary. */
function basename(filePath: string | null): string {
  if (!filePath) return '';
  const segments = filePath.split(/[/\\]/).filter(Boolean);
  return segments[segments.length - 1] ?? filePath;
}

function summarizeInput(input: unknown): string {
  if (input === null || input === undefined) return '';
  if (typeof input === 'string') return input.slice(0, 120);
  try {
    const json = JSON.stringify(input);
    return json.length > 120 ? `${json.slice(0, 120)}...` : json;
  } catch {
    // report-ok: a tool input JSON cannot serialize is summarized by its string form.
    return String(input);
  }
}

function prettyJson(input: unknown): string {
  try {
    return JSON.stringify(input, null, 2);
  } catch {
    // report-ok: a tool input JSON cannot serialize is shown in its string form.
    return String(input);
  }
}
