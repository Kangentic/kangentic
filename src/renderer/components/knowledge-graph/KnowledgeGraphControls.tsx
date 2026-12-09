/**
 * The Knowledge Graph's left panel: what is on the map, how it is divided, how it
 * is drawn, and what is in the index.
 *
 * FOUR cards in one stack, in the order a question is scoped: Filter (Projects,
 * then time and status), Regions (Detail, then the list it recuts), Display
 * (Color by, Show), then Index. The first three are open by default because they
 * are what you touch; Index is closed because it is reference you consult, and
 * it opens to the side. Filter comes first because it is also the scope a
 * question is asked in, and the time and status rows used to sit inside Display,
 * where they read as drawing options rather than scope.
 *
 * The gap between cards is deliberate, and so is how SMALL it is. This started
 * as two floating panels pinned to the top and bottom of the left edge with a
 * screen-height void between them, which read as two unrelated things; pulling
 * them into one continuous slab then went too far the other way. A small gap
 * states the seam without scattering the panel.
 *
 * The old horizontal strip this replaced put counts, a view switch, a colour
 * switch, two raw checkboxes and a filter in one undifferentiated row, which
 * produced four concrete misreadings: the group labels looked like options,
 * "Links" was both a count and a toggle forty pixels apart, "Depth" was a colour
 * mode meaning conversation length sitting next to a 3D view, and "36
 * unconnected" was a filter that looked like a statistic. Hence labelled groups,
 * shared controls instead of raw checkboxes, "Depth" renamed to "Length", the
 * count moved away from the toggle, and the filter stated as a filter.
 *
 * EXPLANATORY TEXT LIVES IN HINTS, not in the layout. A description under a
 * control reflows the whole panel when the selection changes (each colour mode's
 * sentence is a different length), and prose sitting inside a control group reads
 * as part of the control rather than as help.
 */

import { useMemo, useState, type ReactNode } from 'react';
import { Funnel, LandPlot, Search, SlidersHorizontal, X } from 'lucide-react';
import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { translateText } from '../../i18n/translate';
import { SegmentedControl, type SegmentedControlOption } from '../SegmentedControl';
import { Select } from '../settings/shared';
import { Tooltip } from '../Tooltip';
import type { KnowledgeGraphColorMode } from './KnowledgeGraphCanvas';
import { clusterHue } from './knowledge-graph-scene';
import type {
  KnowledgeGraphCoverageSummary,
  KnowledgeGraphGranularity,
  KnowledgeGraphIndexSummary,
} from '../../../shared/types';
import { CARD_CLASS, CARD_SURFACE_CLASS, GroupLabel, SectionHeader } from './panel-card';
import { KnowledgeGraphIndexCard } from './KnowledgeGraphIndexCard';
import { TASK_OUTCOME_LABELS, type KnowledgeGraphTaskOutcome } from '../../../shared/retrieval/knowledge-graph-task-fields';

/**
 * How far back a conversation's last activity may be. Three choices, to line up
 * in columns with the status row's three (Any, Done, Open).
 */
export type KnowledgeGraphTimeWindow = 'any' | '30d' | '90d';

export const TIME_WINDOW_DAYS: Readonly<Record<Exclude<KnowledgeGraphTimeWindow, 'any'>, number>> = {
  '30d': 30,
  '90d': 90,
};

/** The narrowest time window, which decides whether the time row can narrow the map. */
export const NARROWEST_WINDOW_DAYS = TIME_WINDOW_DAYS['30d'];

/**
 * The facets the map can be scoped by.
 *
 * These are the SAME dimensions the colour modes encode, which is the point:
 * before this you could colour by status and see which work was still open,
 * but you could not scope the map to it. Anything the map can show you, it can
 * now show you only.
 *
 * They INTERSECT with each other and with search rather than replacing it, so
 * "pairing" + Open is open pairing work, not one or the other.
 */
export interface KnowledgeGraphFacets {
  /**
   * Regions switched OFF, by cluster index.
   *
   * Stored as the exclusions rather than the inclusions so the default is the
   * empty set, which means "everything". Storing the inclusions would require
   * knowing how many regions exist before the projection has loaded, and would
   * silently hide a new region the next build discovers.
   *
   * This replaced a single-select "All regions / one region" dropdown, which
   * could only ever answer "just this one". The regions ARE the map's domains,
   * so comparing two of them, or hiding one noisy area, is the natural thing to
   * want and the dropdown could express neither.
   */
  hiddenRegions: ReadonlySet<number>;
  since: KnowledgeGraphTimeWindow;
  outcome: 'any' | KnowledgeGraphOutcome;
}

export const EMPTY_FACETS: KnowledgeGraphFacets = {
  hiddenRegions: new Set<number>(),
  since: 'any',
  outcome: 'any',
};

/** True when nothing is scoped, so callers can skip the intersection entirely. */
export function facetsAreEmpty(facets: KnowledgeGraphFacets): boolean {
  return facets.hiddenRegions.size === 0 && facets.since === 'any' && facets.outcome === 'any';
}

/**
 * Which filter segments can narrow THIS corpus.
 *
 * Both rows always show all three segments, so a scope change never adds or
 * removes a row or a segment. A segment that could only return what "Any"
 * returns stays in place, disabled, and its tooltip says why. Time is the
 * subtle one: if every conversation is inside the narrowest window then both
 * windows and "Any time" select identically, even though the timestamps exist.
 */
export interface FacetAvailability {
  since: boolean;
  /**
   * The statuses a segment can select, in display order: on the map, and not
   * on every node of it (selecting the only status there is selects everything).
   */
  outcomes: ReadonlyArray<KnowledgeGraphOutcome>;
  /** The statuses on the map at all, which picks a disabled segment's reason. */
  presentOutcomes: ReadonlyArray<KnowledgeGraphOutcome>;
}

/**
 * A task's status, read by its lane: Done or Open. The internal values keep the
 * word `outcome`, and the labels are the board's own (`TASK_OUTCOME_LABELS`), so
 * the map, its filter and an answer's rows all say the same thing.
 */
export type KnowledgeGraphOutcome = KnowledgeGraphTaskOutcome;

/** The time filter's segments, the full window as each one's name and tooltip. */
const TIME_OPTIONS: ReadonlyArray<{
  value: KnowledgeGraphTimeWindow;
  label: MessageDescriptor;
  fullName: MessageDescriptor;
  testId: string;
}> = [
  { value: 'any', label: msg`Any`, fullName: msg`Any time`, testId: 'knowledge-graph-filter-since-any' },
  { value: '30d', label: msg`30 days`, fullName: msg`Last 30 days`, testId: 'knowledge-graph-filter-since-30d' },
  { value: '90d', label: msg`90 days`, fullName: msg`Last 90 days`, testId: 'knowledge-graph-filter-since-90d' },
];

/** Display order, independent of whatever order the corpus happened to yield. */
export const OUTCOME_ORDER: ReadonlyArray<KnowledgeGraphOutcome> = ['done', 'active'];

export const NO_FACETS_AVAILABLE: FacetAvailability = { since: false, outcomes: [], presentOutcomes: [] };

/** A time window's tooltip when nothing on the map is older than the narrowest one. */
function noOlderWorkReason(): string {
  const days = NARROWEST_WINDOW_DAYS;
  return translateText(msg`Nothing on this map is older than ${days} days`);
}

/**
 * Every colour mode, in display order. What is OFFERED is filtered from this by
 * `availableColorModes`, so a mode this index cannot express never appears.
 *
 * One word each, deliberately. "Conversation length" was the odd one out in a
 * list of single words, and the qualifier turned out to be unnecessary once
 * Duration and Cost sat beside it: three magnitudes in a row disambiguate each
 * other far better than a longer name does, and the hint carries the rest.
 *
 * The three are not three readings of one thing, which was measured rather than
 * assumed on the real 648-conversation corpus: length to duration 0.507, length
 * to cost 0.560, duration to cost 0.664.
 */
const COLOR_OPTIONS: ReadonlyArray<{ value: KnowledgeGraphColorMode; label: MessageDescriptor; hint: MessageDescriptor }> = [
  { value: 'cluster', label: msg`Topic`, hint: msg`Color by the region of the map each conversation sits in` },
  { value: 'recency', label: msg`Recency`, hint: msg`Warm is recent, cool is old - shows where your attention has moved` },
  { value: 'outcome', label: msg`Status`, hint: msg`Green is done, amber is still open on the board, grey has no task` },
  {
    value: 'size',
    label: msg`Length`,
    hint: msg`How much transcript the conversation holds: warm and bright is long, deep indigo is short. This is text, not time or money - a long conversation is often a cheap one`,
  },
  {
    value: 'duration',
    label: msg`Duration`,
    hint: msg`How long the conversation ran for in wall time: warm and bright is slow, deep indigo is quick. A brief conversation can still be a slow one`,
  },
  {
    value: 'cost',
    label: msg`Cost`,
    hint: msg`What the conversation cost to run: warm and bright is expensive, deep indigo is cheap. Conversations with no recorded cost draw at the cheap end`,
  },
];

/** Keyed rather than listed, so the rendered set is driven by what the corpus
 *  can actually express while the copy stays in one place. */
const GRANULARITY_OPTIONS: Record<
  KnowledgeGraphGranularity,
  { value: KnowledgeGraphGranularity; label: MessageDescriptor; tip: MessageDescriptor }
> = {
  coarse: { value: 'coarse', label: msg`Coarse`, tip: msg`Fewer, broader regions` },
  balanced: {
    value: 'balanced',
    label: msg`Balanced`,
    tip: msg`The default: regions of roughly 10 to 26 conversations`,
  },
  fine: { value: 'fine', label: msg`Fine`, tip: msg`More, narrower regions` },
};

/**
 * Why a status segment is off, one sentence per status: there is no task of
 * that status on the map, or every task has it.
 */
function outcomeDisabledReason(outcome: KnowledgeGraphOutcome, cause: 'absent' | 'everywhere'): string {
  switch (outcome) {
    case 'done':
      return translateText(cause === 'absent' ? msg`No done tasks on this map` : msg`Every task on this map is done`);
    case 'active':
      return translateText(cause === 'absent' ? msg`No open tasks on this map` : msg`Every task on this map is open`);
  }
}

/**
 * Regions above which the list gets a filter field.
 *
 * A control that can only ever do nothing is not rendered - the rule this
 * surface already follows for the dead facet rows and the Detail chips - and a
 * text box over four rows is exactly that. The number comes from the eight real
 * project indexes measured in Round 26: the seven small ones top out at EIGHT
 * regions across all three granularities, and the 646-conversation one starts at
 * TWENTY-TWO. Anything in 9..21 therefore hides on every small project and shows
 * on the large one; 12 sits in the middle of that gap rather than on either edge.
 */
const REGION_FILTER_MIN = 12;

/** Case-insensitive substring, on the label the row actually shows. */
function regionMatches(label: string, query: string): boolean {
  return label.toLowerCase().includes(query.trim().toLowerCase());
}

export interface KnowledgeGraphControlsProps {
  colorMode: KnowledgeGraphColorMode;
  onColorModeChange: (mode: KnowledgeGraphColorMode) => void;
  /** Only the modes this index can express - see `availableColorModes`. A mode
   *  that would paint every node the same is not offered. */
  availableColorModes: ReadonlyArray<KnowledgeGraphColorMode>;
  showLabels: boolean;
  onShowLabelsChange: (show: boolean) => void;
  showTitles: boolean;
  onShowTitlesChange: (show: boolean) => void;
  showEdges: boolean;
  onShowEdgesChange: (show: boolean) => void;
  facets: KnowledgeGraphFacets;
  onFacetsChange: (facets: KnowledgeGraphFacets) => void;
  /** Rows with nothing to offer on this corpus are not rendered at all. */
  facetAvailability: FacetAvailability;
  /** One entry per region, in cluster order, for the Regions section. `group`
   *  names the project a region belongs to when the map holds several; the list
   *  groups under it. */
  regions: ReadonlyArray<{ id: number; label: string; count: number; group?: string }>;
  granularity: KnowledgeGraphGranularity;
  /** Only those that cut the map differently - see `availableGranularities`. */
  availableGranularities: KnowledgeGraphGranularity[];
  onGranularityChange: (granularity: KnowledgeGraphGranularity) => void;
  coverage: KnowledgeGraphCoverageSummary;
  /** Every corpus the index holds, and its size on disk. */
  index: KnowledgeGraphIndexSummary;
  semanticAvailable: boolean;
  edgeCount: number;
  /** The Projects picker, rendered at the top of Filter. Absent when fewer than
   *  two projects have an index, since a one-option scope is a dead control. */
  projectsPicker?: ReactNode;
  /** Opens Settings > Knowledge Graph, where the index is rebuilt and its model and
   *  summaries are set. Absent in the detached window, which has no settings. */
  onOpenSettings?: () => void;
}

/**
 * One region, as a toggle.
 *
 * The whole row is the control rather than a separate checkbox, because the
 * swatch and the name are what the eye is aiming at anyway. Off is expressed by
 * draining the row rather than by hiding it - the region still exists, and a
 * list that reflowed as you toggled would be much harder to work through.
 */
function RegionRow({
  label,
  count,
  hue,
  on,
  onToggle,
}: {
  label: string;
  count: number;
  hue: number;
  on: boolean;
  onToggle: () => void;
}) {
  const { t } = useLingui();
  return (
    <Tooltip label={on ? t`Hide ${label}` : t`Show ${label}`}>
      <button
        type="button"
        onClick={onToggle}
        role="switch"
        aria-checked={on}
        className={`flex w-full items-center gap-2 rounded px-1.5 py-1 text-left transition-colors cursor-pointer hover:bg-surface-hover ${on ? '' : 'opacity-45'}`}
        data-testid="knowledge-graph-region-row"
        data-region-on={on}
      >
        <span
          className="h-2.5 w-2.5 flex-shrink-0 rounded-full border"
          style={{
            backgroundColor: on ? `hsl(${hue} 68% 62%)` : 'transparent',
            borderColor: `hsl(${hue} 68% 62%)`,
          }}
          aria-hidden
        />
        <span className="min-w-0 flex-1 truncate text-[11px] text-fg">{label}</span>
        <span className="flex-shrink-0 text-[11px] tabular-nums text-fg-faint">{count}</span>
      </button>
    </Tooltip>
  );
}

/**
 * The Regions card over a long list. It is the one card that gives way: it
 * takes the height the others leave and its list scrolls, so the panel itself
 * does not, and Index stays in view at the bottom. It keeps about three rows,
 * below which the list stops being one; only a window too short for even that
 * lets the panel scroll.
 */
const REGIONS_FLEX_CARD_CLASS = `flex min-h-[15rem] flex-col ${CARD_SURFACE_CLASS}`;

export function KnowledgeGraphControls({
  colorMode,
  onColorModeChange,
  availableColorModes,
  showLabels,
  onShowLabelsChange,
  showTitles,
  onShowTitlesChange,
  showEdges,
  onShowEdgesChange,
  facets,
  onFacetsChange,
  facetAvailability,
  regions,
  granularity,
  availableGranularities,
  onGranularityChange,
  coverage,
  index,
  semanticAvailable,
  edgeCount,
  projectsPicker,
  onOpenSettings,
}: KnowledgeGraphControlsProps) {
  const { t } = useLingui();
  // Open by default: these three are controls the user acts on.
  const [filterCollapsed, setFilterCollapsed] = useState(false);
  const [regionsCollapsed, setRegionsCollapsed] = useState(false);
  const [displayCollapsed, setDisplayCollapsed] = useState(false);
  const [regionQuery, setRegionQuery] = useState('');

  const shownRegionCount = regions.filter((region) => !facets.hiddenRegions.has(region.id)).length;
  const regionCount = regions.length;
  const colorHint = COLOR_OPTIONS.find((option) => option.value === colorMode)?.hint;
  const regionFilterable = regions.length >= REGION_FILTER_MIN;
  const listedRegions = useMemo(
    () => (regionFilterable && regionQuery.trim() !== ''
      ? regions.filter((region) => regionMatches(region.label, regionQuery))
      : regions),
    [regions, regionQuery, regionFilterable],
  );
  // Grouped by project only when the map holds more than one.
  const regionGroups = useMemo(() => {
    const groups: Array<{ name: string | null; regions: Array<(typeof listedRegions)[number]> }> = [];
    for (const region of listedRegions) {
      const name = region.group ?? null;
      const last = groups[groups.length - 1];
      if (last && last.name === name) last.regions.push(region);
      else groups.push({ name, regions: [region] });
    }
    return groups;
  }, [listedRegions]);
  const grouped = regionGroups.some((group) => group.name !== null) && regionGroups.length > 1;

  const showRegionList = regions.length > 1;
  const showDetail = availableGranularities.length > 1;

  const toggleRegion = (regionId: number): void => {
    const next = new Set(facets.hiddenRegions);
    if (next.has(regionId)) next.delete(regionId);
    else next.add(regionId);
    onFacetsChange({ ...facets, hiddenRegions: next });
  };

  return (
    // Capped at the height it is given. A long region list scrolls inside its
    // card rather than the panel scrolling; the panel scrolls only when even
    // the other cards fill it (measured: under about 890 px of window, and at
    // the 900x600 floor Filter, Display and Index alone need 510 of its 450).
    // Four cards, in the order a question is scoped: what is on the map, how it
    // is divided, how it is drawn, then reference.
    <div
      className="pointer-events-auto flex max-h-full w-64 flex-col gap-3 overflow-y-auto"
      data-testid="knowledge-graph-controls"
    >
      <div className={CARD_CLASS} data-testid="knowledge-graph-filter-card">
        <SectionHeader
          icon={<Funnel size={13} aria-hidden />}
          label={t`Filter`}
          collapsed={filterCollapsed}
          onToggle={() => setFilterCollapsed((current) => !current)}
          testId="knowledge-graph-filter-toggle"
        />
        {!filterCollapsed ? (
          // The scope of the map, and of any question asked of it.
          <div className="space-y-3 px-3 pb-3">
            {projectsPicker != null ? (
              <div>
                <GroupLabel hint={t`Which projects the map shows and a question is asked across. Starts on the open project.`}>
                  {t`Projects`}
                </GroupLabel>
                {projectsPicker}
              </div>
            ) : null}
            {/* A STACK of rows rather than one control, because these are
                independent questions. Segmented rather than dropdowns: short
                fixed choices show every option and cost one click. No group
                labels, which would add 40px and bring the panel's scrollbar
                back sooner; each row's options say what they are (days,
                statuses), and each option's full name is its accessible name
                and tooltip. Quiet and tight, to match the rest of the panel.
                Both rows always show, three segments each, so a scope change
                never moves the panel: a segment that cannot narrow this map
                stays in place, disabled, and says why. */}
            <div className="space-y-1.5">
              <SegmentedControl
                options={TIME_OPTIONS.map((option): SegmentedControlOption<KnowledgeGraphTimeWindow> => {
                  const fullName = translateText(option.fullName);
                  const shown = {
                    value: option.value,
                    label: translateText(option.label),
                    ariaLabel: fullName,
                    tip: fullName,
                    testId: option.testId,
                  };
                  return option.value === 'any' || facetAvailability.since
                    ? shown
                    : { ...shown, disabledReason: noOlderWorkReason(), disabled: true };
                })}
                value={facets.since}
                onChange={(since) => onFacetsChange({ ...facets, since })}
                ariaLabel={t`Filter by when the conversation was last active`}
                testId="knowledge-graph-filter-since"
                quiet
                tight
                fullWidth
              />

              <SegmentedControl
                options={[
                  { value: 'any' as const, label: t`Any`, ariaLabel: t`Any status`, testId: 'knowledge-graph-filter-outcome-any' },
                  ...OUTCOME_ORDER.map((outcome) => {
                    const selectable = facetAvailability.outcomes.includes(outcome);
                    const present = facetAvailability.presentOutcomes.includes(outcome);
                    const label = translateText(TASK_OUTCOME_LABELS[outcome]);
                    let disabledReason: string | undefined;
                    if (!present) disabledReason = outcomeDisabledReason(outcome, 'absent');
                    else if (!selectable) disabledReason = outcomeDisabledReason(outcome, 'everywhere');
                    return {
                      value: outcome,
                      label,
                      ariaLabel: label,
                      disabledReason,
                      disabled: !selectable,
                      testId: `knowledge-graph-filter-outcome-${outcome}`,
                    };
                  }),
                ]}
                value={facets.outcome}
                onChange={(outcome) => onFacetsChange({ ...facets, outcome })}
                ariaLabel={t`Filter by the task's status`}
                testId="knowledge-graph-filter-outcome"
                quiet
                tight
                fullWidth
              />
            </div>
          </div>
        ) : null}
      </div>

      {showRegionList || showDetail ? (
        <div
          className={showRegionList && regionFilterable && !regionsCollapsed ? REGIONS_FLEX_CARD_CLASS : CARD_CLASS}
          data-testid="knowledge-graph-regions-card"
        >
          <SectionHeader
            icon={<LandPlot size={13} aria-hidden />}
            label={t`Regions`}
            collapsed={regionsCollapsed}
            onToggle={() => setRegionsCollapsed((current) => !current)}
            testId="knowledge-graph-regions-toggle"
          />
          {!regionsCollapsed ? (
            <div className="flex min-h-0 flex-1 flex-col px-3 pb-3">
              {/* Detail sits directly above the list it recuts. Only the
                  granularities that produce a DIFFERENT map: on a small index
                  every band clamps to the same region count, so the other chips
                  would repaint the identical picture. */}
              {showDetail ? (
                <div className={`shrink-0 ${showRegionList ? 'mb-3' : ''}`}>
                  <GroupLabel hint={t`How finely the map is cut into regions. Each one is computed with the map, so switching is instant. No measurement can pick this for you: every way of scoring a clustering prefers the fewest regions on a cloud this continuous, so it is a question of how much detail you want to read.`}>
                    {t`Detail`}
                  </GroupLabel>
                  <SegmentedControl
                    options={availableGranularities.map((value) => {
                      const option = GRANULARITY_OPTIONS[value];
                      return { value: option.value, label: translateText(option.label), tip: translateText(option.tip) };
                    })}
                    value={granularity}
                    onChange={onGranularityChange}
                    ariaLabel={t`Region detail`}
                    testId="knowledge-graph-granularity"
                    fullWidth
                  />
                </div>
              ) : null}

              {showRegionList ? (
                <>
                  {/* The map's domains, each independently switchable. All on by
                      default: the map means the whole index until the user says
                      otherwise. */}
                  <div className="mb-1.5 flex shrink-0 items-center justify-between">
                    <span className="text-[11px] text-fg-muted">
                      <Trans>{shownRegionCount} of {regionCount} shown</Trans>
                    </span>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => onFacetsChange({ ...facets, hiddenRegions: new Set() })}
                        disabled={facets.hiddenRegions.size === 0}
                        className="rounded px-1.5 py-0.5 text-[11px] text-fg-muted hover:bg-surface-hover hover:text-fg disabled:opacity-40 disabled:hover:bg-transparent cursor-pointer disabled:cursor-default"
                        data-testid="knowledge-graph-regions-all"
                      >
                        <Trans>All</Trans>
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          onFacetsChange({ ...facets, hiddenRegions: new Set(regions.map((region) => region.id)) })
                        }
                        disabled={shownRegionCount === 0}
                        className="rounded px-1.5 py-0.5 text-[11px] text-fg-muted hover:bg-surface-hover hover:text-fg disabled:opacity-40 disabled:hover:bg-transparent cursor-pointer disabled:cursor-default"
                        data-testid="knowledge-graph-regions-none"
                      >
                        <Trans>None</Trans>
                      </button>
                    </div>
                  </div>
                  {/* Narrows the LIST, never the map. All and None stay scoped to
                      every region, which is what the "N of M shown" line above
                      them names; re-scoping them off a text box would be a hidden
                      mode, and hiding regions the user cannot see is the one
                      mistake this list can make. */}
                  {regionFilterable ? (
                    <div className="relative mb-1.5 shrink-0">
                      <Search
                        size={12}
                        className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-fg-muted"
                        aria-hidden
                      />
                      <input
                        value={regionQuery}
                        onChange={(event) => setRegionQuery(event.target.value)}
                        placeholder={t`Find a region`}
                        aria-label={t`Find a region`}
                        data-testid="knowledge-graph-region-filter"
                        className="w-full rounded border border-edge/60 bg-surface-control/60 py-1 pl-7 pr-6 text-[11px] text-fg placeholder:text-fg-muted outline-none focus:border-edge-input"
                      />
                      {regionQuery ? (
                        <button
                          type="button"
                          onClick={() => setRegionQuery('')}
                          className="absolute right-1 top-1/2 -translate-y-1/2 rounded p-0.5 text-fg-muted hover:bg-surface-hover hover:text-fg cursor-pointer"
                          aria-label={t`Clear region filter`}
                          data-testid="knowledge-graph-region-filter-clear"
                        >
                          <X size={12} />
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                  {/* The one scroller in the panel: the region count reaches
                      forty on a large index, so the list takes the height the
                      other cards leave. The count and the bulk actions stay
                      OUTSIDE it, since they are how you recover from a long
                      list rather than part of it. */}
                  <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto pr-0.5" data-testid="knowledge-graph-region-list">
                    {listedRegions.length === 0 ? (
                      <p
                        className="px-1.5 py-2 text-[11px] text-fg-muted"
                        data-testid="knowledge-graph-region-filter-empty"
                      >
                        <Trans>No region matches that.</Trans>
                      </p>
                    ) : regionGroups.map((group, groupIndex) => (
                      // Keyed by position too: two projects can share a name.
                      <div key={`${groupIndex}:${group.name ?? 'regions'}`}>
                        {grouped && group.name ? (
                          <div
                            className="px-1.5 pb-0.5 pt-2 text-[11px] font-semibold uppercase tracking-wide text-fg-muted"
                            data-testid="knowledge-graph-region-group"
                          >
                            {group.name}
                          </div>
                        ) : null}
                        {group.regions.map((region) => (
                          <RegionRow
                            key={region.id}
                            label={region.label}
                            count={region.count}
                            hue={clusterHue(region.id)}
                            on={!facets.hiddenRegions.has(region.id)}
                            onToggle={() => toggleRegion(region.id)}
                          />
                        ))}
                      </div>
                    ))}
                  </div>
                </>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className={CARD_CLASS}>
        <SectionHeader
          icon={<SlidersHorizontal size={13} aria-hidden />}
          label={t`Display`}
          collapsed={displayCollapsed}
          onToggle={() => setDisplayCollapsed((current) => !current)}
          testId="knowledge-graph-controls-toggle"
        />

        {!displayCollapsed ? (
          <div className="space-y-3 px-3 pb-3">
            <div>
              <GroupLabel hint={colorHint === undefined ? undefined : translateText(colorHint)}>
                {t`Color by`}
              </GroupLabel>
              {/* A Select, not a SegmentedControl: four labels overflowed the
                  panel at every width tried, cutting the last option in half. */}
              <Select
                value={colorMode}
                onChange={(event) => onColorModeChange(event.target.value as KnowledgeGraphColorMode)}
                aria-label={t`Color conversations by`}
                data-testid="knowledge-graph-color-mode"
              >
                {/* Only the modes this corpus can actually express. An option
                    that paints every node identically is a dead control. */}
                {COLOR_OPTIONS.filter(
                  (option) => availableColorModes.includes(option.value),
                ).map((option) => (
                  <option key={option.value} value={option.value}>{translateText(option.label)}</option>
                ))}
              </Select>
            </div>

            <div>
              <GroupLabel>{t`Show`}</GroupLabel>
              <div className="space-y-1.5">
                {/* "Regions", not "Labels": there are two kinds of label on this
                    map, and the generic word stopped saying which one this row
                    governs. */}
                <SegmentedControl
                  options={[
                    { value: 'on', label: t`Regions` },
                    { value: 'off', label: t`Hidden` },
                  ]}
                  value={showLabels ? 'on' : 'off'}
                  onChange={(value) => onShowLabelsChange(value === 'on')}
                  ariaLabel={t`Region labels`}
                  testId="knowledge-graph-toggle-labels"
                  fullWidth
                />
                {/* On by default. Titles are the map's main source of context
                    clues, so this is an OFF switch for a map the user finds busy,
                    not an opt-in they have to find. */}
                <SegmentedControl
                  options={[
                    { value: 'on', label: t`Titles` },
                    { value: 'off', label: t`Hidden` },
                  ]}
                  value={showTitles ? 'on' : 'off'}
                  onChange={(value) => onShowTitlesChange(value === 'on')}
                  ariaLabel={t`Conversation titles`}
                  testId="knowledge-graph-toggle-titles"
                  fullWidth
                />
                <SegmentedControl
                  options={[
                    { value: 'on', label: t`Links` },
                    { value: 'off', label: t`Hidden` },
                  ]}
                  value={showEdges ? 'on' : 'off'}
                  onChange={(value) => onShowEdgesChange(value === 'on')}
                  ariaLabel={t`Similarity links`}
                  testId="knowledge-graph-toggle-edges"
                  fullWidth
                />
              </div>
            </div>
          </div>
        ) : null}
      </div>

      <KnowledgeGraphIndexCard
        index={index}
        coverage={coverage}
        semanticAvailable={semanticAvailable}
        edgeCount={edgeCount}
        onOpenSettings={onOpenSettings}
      />
    </div>
  );
}
