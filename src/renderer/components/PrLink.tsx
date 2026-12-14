import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { ExternalLink, type LucideIcon } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { Pill, PILL_CARD_SIZE_CLASS } from './Pill';
import { Tooltip } from './Tooltip';
import { useLinkOpener } from '../hooks/useLinkOpener';
import { prStatePresentation, prPillPresentation, prCardPresentation, prMergeReadinessTooltip } from '../lib/pr-state';
import { choosePrPillForm, type PrPillForm } from '../lib/pr-pill-fit';
import { observeResize } from '../utils/shared-resize-observer';
import { CARD_FULL_ROW_SLOT_CLASS, CARD_SLOT_CLASS } from './link-pill-classes';
import { ArtifactPlatformLogo } from './VendorMark';
import { ARTIFACT_PLATFORM_MARKS } from './artifact-platform-marks';
import { artifactPlatformOf } from '../../shared/artifacts/artifact-platforms';
import { usePrSignInStore } from '../stores/pr-sign-in-store';
import type { PRMergeReadiness, PRState } from '../../shared/types';

interface PrLinkProps {
  prUrl: string;
  prNumber: number | null;
  prState: PRState | null | undefined;
  /**
   * Optional so a caller that predates readiness (or a row that never judged
   * it) degrades to the plain state pill rather than failing to compile.
   */
  prMergeReadiness?: PRMergeReadiness | null;
  /**
   * The task the PR belongs to, so Ctrl or Cmd click can open it in the
   * Kangentic browser of that task's window when one is open (`useLinkOpener`).
   */
  taskId?: string | null;
  /**
   * `card` is the board card's pill (#1317, #1330): the 22px card size, `#1290`
   * with no "PR" word and no open icon, and the state as an icon and a word
   * after the number (`prCardPresentation`). `default` is every other surface.
   */
  variant?: 'default' | 'card';
  /**
   * On the card: `share` takes an equal share of the link row, `full` a row of
   * its own under the issue and artifact, when the card shows all three (#1342).
   */
  cardRow?: 'share' | 'full';
  testId: string;
  className?: string;
}

/**
 * The mark of the host a PR lives on (GitHub, GitLab, Bitbucket), for the head
 * of its tip. Read from the link through the artifact-platform table, so no
 * provider is named here. A host the table does not pin (a self-managed GitLab,
 * a Bitbucket Data Center server) or one with no mark (Azure DevOps) gets none,
 * never the generic link icon.
 */
export function prHostMarkId(prUrl: string): string | null {
  const platformId = artifactPlatformOf(prUrl)?.id ?? null;
  return platformId !== null && ARTIFACT_PLATFORM_MARKS[platformId] !== undefined ? platformId : null;
}

/**
 * What a PR's open control says on hover: the host's mark and the PR and the
 * state it is in (the readiness sentence while a verdict shows, else the state
 * word, "merged" or "draft"), a line naming where to connect the host when
 * Kangentic holds no sign-in for it, then where a click and a Ctrl or Cmd click
 * open it. Shared by the pill and the icon-only button so the two can never word
 * it differently.
 */
function usePrOpenTip(
  prUrl: string,
  prNumber: number | null,
  prState: PRState | null | undefined,
  prMergeReadiness: PRMergeReadiness | null | undefined,
): { label: string; detail: string | undefined; headIcon: ReactNode; note: string | undefined; recheck: () => void } {
  const { t } = useLingui();
  const label = prNumber != null ? t`PR #${prNumber}` : t`Pull request`;
  const detail = prMergeReadinessTooltip(prState, prMergeReadiness)
    ?? (prStatePresentation(prState, prMergeReadiness).label || undefined);
  const markId = prHostMarkId(prUrl);
  const headIcon = markId !== null ? <ArtifactPlatformLogo platformId={markId} size={12} /> : undefined;
  const requestSignIn = usePrSignInStore((state) => state.request);
  const hostName = usePrSignInStore((state) => state.missingByUrl[prUrl] ?? null);
  useEffect(() => {
    requestSignIn(prUrl);
  }, [prUrl, requestSignIn]);
  const note = hostName !== null ? t`Connect ${hostName} in Backlog > Import Tasks` : undefined;
  // Asked as the tip starts to open, on hover or on Tab: main answers from memory
  // well inside the tip's dwell, so the line is current when it shows.
  const recheckSignIn = usePrSignInStore((state) => state.recheck);
  const recheck = useCallback(() => recheckSignIn(prUrl), [prUrl, recheckSignIn]);
  return { label, detail, headIcon, note, recheck };
}

/**
 * A PR's pill. Clicking opens the PR.
 *
 * The board card (`variant="card"`) draws the state after the number
 * (`CardPrLink`). Every other surface (the Agent Monitor card) draws one state
 * glyph, "PR #38" and a muted open icon, the whole pill tinted to the state
 * (`prPillPresentation`), with no state word: the glyph and the tint carry it
 * and the tooltip says it. While checks are queued or running there, an inset
 * ring pulses at 2800ms (`.kng-pr-pulse`).
 */
export function PrLink(props: PrLinkProps) {
  if (props.variant === 'card') return <CardPrLink {...props} />;
  return <DefaultPrLink {...props} />;
}

function DefaultPrLink({ prUrl, prNumber, prState, prMergeReadiness, taskId, testId, className }: PrLinkProps) {
  const { t } = useLingui();
  const ringRef = useRef<HTMLSpanElement>(null);
  const openTip = usePrOpenTip(prUrl, prNumber, prState, prMergeReadiness);
  const opener = useLinkOpener(taskId);
  const { glyph: Glyph, toneClass, pulse } = prPillPresentation(prState, prMergeReadiness);
  // Anchor the pulse to the document timeline, as ActivityMark does for the
  // activity marks, so every running pill breathes in phase and a re-mount
  // (a project switch, a restored window) continues the cycle instead of
  // replaying it from the start.
  useLayoutEffect(() => {
    const ring = ringRef.current;
    if (!ring || typeof ring.getAnimations !== 'function') return;
    for (const animation of ring.getAnimations()) animation.startTime = 0;
  }, [pulse]);

  // pr_number can be null (a PR linked before number tracking); fall back to a
  // bare "PR" label rather than rendering the literal string "PR #null".
  const prLabel = prNumber != null ? t`PR #${prNumber}` : t`PR`;
  return (
    <Tooltip label={openTip.label} detail={openTip.detail} headIcon={openTip.headIcon} note={openTip.note} rows={opener.rows}>
      <Pill
        shape="square"
        size="xs"
        onPointerEnter={openTip.recheck}
        onFocus={openTip.recheck}
        onClick={(event: MouseEvent) => {
          event.stopPropagation();
          opener.open(prUrl, event);
        }}
        className={`relative transition-colors ${toneClass} hover:brightness-125 ${className ?? ''}`}
        data-testid={testId}
        data-pr-state={prState ?? 'unknown'}
        data-pr-readiness={prMergeReadiness ?? ''}
      >
        <Glyph size={13} className="flex-shrink-0" aria-hidden="true" />
        {prLabel}
        <ExternalLink size={11} className="flex-shrink-0 opacity-60" aria-hidden="true" />
        {pulse && (
          <span
            ref={ringRef}
            aria-hidden="true"
            data-testid={`${testId}-pulse`}
            className="kng-pr-pulse pointer-events-none absolute inset-0 rounded-[inherit] ring-1 ring-inset ring-current"
          />
        )}
      </Pill>
    </Tooltip>
  );
}

/** The measuring copies' layout: Pill's own `card` size, so a copy measures exactly what the pill draws. */
const CARD_PILL_LAYOUT_CLASS = `inline-flex items-center whitespace-nowrap ${PILL_CARD_SIZE_CLASS}`;

/** The 1px rule between the number and the state (6F), at 35% of the pill's tone. */
function StateDivider() {
  return <span aria-hidden="true" className="mx-px block h-3 w-px flex-shrink-0 bg-current opacity-35" />;
}

/** The state part after the number in one form: nothing, the icon, or the rule, the icon and the word. */
function StatePart({ form, stateIcon: StateIcon, word }: { form: PrPillForm; stateIcon: LucideIcon | null; word: string }): ReactNode {
  if (form === 'bare') return null;
  const icon = StateIcon ? <StateIcon size={12} className="flex-shrink-0" aria-hidden="true" /> : null;
  if (form === 'icon') return icon;
  return (
    <>
      <StateDivider />
      {icon}
      <span className="text-[11px] opacity-65">{word}</span>
    </>
  );
}

/**
 * The board card's PR pill (#1330): `glyph #12 | icon Word`, the word only when
 * the whole word fits, else `glyph #12 icon`, else `#12` alone. The lead glyph
 * says what the PR is, the icon whether it can merge (`prCardPresentation`).
 * Nothing on it moves: checks in flight show a still clock.
 *
 * Which form shows is measured, in the current language: two invisible copies
 * of the pill give the `word` and `icon` widths, and the slot's room comes from
 * one shared ResizeObserver. The slot is a share of the row, or a row of its
 * own, whatever it holds, so the choice cannot feed back into the room it
 * measures. The form that shows always fits, so the content stays centered.
 *
 * The text is not trimmed to its cap height (#1342), as the issue title and
 * the artifact name beside it are not: trimmed, the number sat up to 1.2px
 * above its icons and above the text in the next pill.
 */
function CardPrLink({ prUrl, prNumber, prState, prMergeReadiness, taskId, cardRow = 'share', testId }: PrLinkProps) {
  const { t } = useLingui();
  const openTip = usePrOpenTip(prUrl, prNumber, prState, prMergeReadiness);
  const opener = useLinkOpener(taskId);
  const { glyph: Glyph, toneClass, stateIcon, word } = prCardPresentation(prState, prMergeReadiness);
  const slotRef = useRef<HTMLSpanElement>(null);
  const wordCopyRef = useRef<HTMLSpanElement>(null);
  const iconCopyRef = useRef<HTMLSpanElement>(null);
  const [form, setForm] = useState<PrPillForm>(stateIcon ? 'icon' : 'bare');

  const choose = useCallback(() => {
    const slot = slotRef.current;
    if (!slot) return;
    // Layout widths, not client rects: the drag overlay tilts the card, and a
    // rotated box's rect is wider than the box.
    const next = choosePrPillForm({
      availableWidth: slot.offsetWidth,
      wordFormWidth: wordCopyRef.current?.offsetWidth ?? Infinity,
      iconFormWidth: iconCopyRef.current?.offsetWidth ?? Infinity,
      hasStateIcon: stateIcon !== null,
      hasWord: word !== '',
    });
    setForm((previous) => (previous === next ? previous : next));
  }, [stateIcon, word]);

  // Re-choose when the content changes (a new state, number or language) and
  // whenever the slot resizes: the column, or a pill joining or leaving the row.
  useLayoutEffect(() => {
    choose();
    const slot = slotRef.current;
    if (!slot) return undefined;
    const stopObserving = observeResize(slot, choose);
    // A web font that lands after the first layout changes every width measured.
    let cancelled = false;
    void document.fonts?.ready.then(() => { if (!cancelled) choose(); });
    return () => {
      cancelled = true;
      stopObserving();
    };
    // `prNumber` is read by neither, but a new number changes the copies'
    // widths without resizing the slot, so it has to re-measure.
  }, [choose, prNumber]);

  // pr_number can be null (a PR linked before number tracking); fall back to a
  // bare "PR" label rather than rendering the literal string "PR #null".
  // The glyph says it is a pull request, so the number carries no "PR".
  const prLabel = prNumber != null ? `#${prNumber}` : t`PR`;
  const content = (shown: PrPillForm) => (
    <>
      <Glyph size={13} className="flex-shrink-0" aria-hidden="true" />
      {/* An element, not bare text: `Pill` trims a bare text child to its cap height. */}
      <span>{prLabel}</span>
      <StatePart form={shown} stateIcon={stateIcon} word={word} />
    </>
  );

  return (
    <span ref={slotRef} className={cardRow === 'full' ? CARD_FULL_ROW_SLOT_CLASS : CARD_SLOT_CLASS}>
      {/* The label is the pill's aria-label, so the tip does not read it again, and the
          state and readiness detail still reach a screen reader. */}
      <Tooltip label={openTip.label} detail={openTip.detail} headIcon={openTip.headIcon} note={openTip.note} rows={opener.rows}>
        <Pill
          shape="square"
          size="card"
          aria-label={openTip.label}
          onPointerEnter={openTip.recheck}
          onFocus={openTip.recheck}
          onClick={(event: MouseEvent) => {
            event.stopPropagation();
            opener.open(prUrl, event);
          }}
          className={`w-full min-w-0 whitespace-nowrap transition-colors ${toneClass} hover:brightness-125`}
          data-testid={testId}
          data-pr-state={prState ?? 'unknown'}
          data-pr-readiness={prMergeReadiness ?? ''}
          data-pr-form={form}
        >
          {content(form)}
        </Pill>
      </Tooltip>
      {/* What the pill would measure as `word` and as `icon`. Invisible, out of
          the flow and out of the accessibility tree; read by `choose`. The
          zero-size clip keeps a copy wider than the slot from adding scroll
          overflow to the lane, and a `w-max` child still reports its own width. */}
      <span aria-hidden="true" className="pointer-events-none invisible absolute left-0 top-0 h-0 w-0 overflow-hidden">
        <span ref={wordCopyRef} data-pr-measure className={`absolute left-0 top-0 w-max ${CARD_PILL_LAYOUT_CLASS}`}>
          {content('word')}
        </span>
        <span ref={iconCopyRef} data-pr-measure className={`absolute left-0 top-0 w-max ${CARD_PILL_LAYOUT_CLASS}`}>
          {content('icon')}
        </span>
      </span>
    </span>
  );
}

interface PrOpenButtonProps {
  prUrl: string;
  prNumber: number | null;
  prState: PRState | null | undefined;
  prMergeReadiness?: PRMergeReadiness | null;
  /** As on `PrLink`: the task whose window may offer a Kangentic browser. */
  taskId?: string | null;
  testId: string;
  className?: string;
}

/**
 * The PR's open control with no pill around it: one open icon, for a place that
 * already names the pull request (the Changes panel's Pull request section).
 * Its tooltip is the pill's, so the PR's number and state are still one hover
 * away where no pill is drawn.
 */
export function PrOpenButton({ prUrl, prNumber, prState, prMergeReadiness, taskId, testId, className }: PrOpenButtonProps) {
  const { t } = useLingui();
  const openTip = usePrOpenTip(prUrl, prNumber, prState, prMergeReadiness);
  const opener = useLinkOpener(taskId);
  return (
    <Tooltip label={openTip.label} detail={openTip.detail} headIcon={openTip.headIcon} note={openTip.note} rows={opener.rows}>
      <button
        type="button"
        aria-label={t`Open pull request`}
        onPointerEnter={openTip.recheck}
        onFocus={openTip.recheck}
        onClick={(event: MouseEvent) => opener.open(prUrl, event)}
        className={`flex items-center text-fg-muted hover:bg-surface-hover hover:text-fg transition-colors ${className ?? ''}`}
        data-testid={testId}
        data-pr-state={prState ?? 'unknown'}
        data-pr-readiness={prMergeReadiness ?? ''}
      >
        {/* The section header chevron's size. Keep it even: an odd size
            centred in the 28px header lands on a half pixel and draws below
            the chevron's line. */}
        <ExternalLink size={14} className="flex-shrink-0" aria-hidden="true" />
      </button>
    </Tooltip>
  );
}
