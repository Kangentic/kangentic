import { memo, useMemo } from 'react';
import type { ReactNode } from 'react';
import { FolderGit2 } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { plural } from '@lingui/core/macro';
import { ActivityMark } from '../ActivityMark';
import { Tooltip } from '../Tooltip';
import type { MonitorSessionRow } from '../../../shared/types';
import { useValuePulse } from '../../hooks/useValuePulse';
import { formatRelativeTime } from '../../lib/datetime';
import { summarize } from './monitor-view-model';

/**
 * The at-a-glance row above the controls.
 *
 * Proportioned after the usage dashboard's HERO tiles rather than its compact
 * ones - big numeral, roomy padding, a supporting line underneath - because on a
 * developer's monitor there is height to spare and a 48px tile with a 12px
 * numeral wastes it. No sparkline: these are instantaneous counts, not series,
 * and a fake trendline would imply history the tile does not have.
 *
 * Each tile carries its state's own tone, and only when the count is non-zero:
 * an amber "Needs you" reads as a call to action, whereas an amber ZERO would be
 * an alarm about nothing.
 *
 * Sized, not stretched. Filling the width with `grid-cols-4` gave four 640px
 * tiles of mostly empty card on a 2560px display, which is why the first version
 * of this band was pulled.
 */

interface SummaryTileProps {
  label: string;
  icon: ReactNode;
  value: number;
  sub?: string;
  /** What the count counts, as the tile's tooltip. */
  tip: string;
  testId: string;
  /** Applied to the numeral and the icon chip only while `value > 0`. */
  tone?: 'attention' | 'active';
}

function SummaryTile({ label, icon, value, sub, tip, testId, tone }: SummaryTileProps) {
  // A constant resetKey is correct here (rather than a project id): the monitor
  // is a machine-global aggregate that never re-points to another context, so
  // there is no restore to suppress - every change IS a live change worth pulsing.
  const pulseRef = useValuePulse(String(value), { resetKey: 'monitor' });
  const lit = value > 0 && tone;

  return (
    <Tooltip label={tip}>
      <div
        className="w-[224px] flex-shrink-0 bg-surface-raised border border-edge rounded-lg px-4 pt-3 pb-3 flex flex-col"
        data-testid={testId}
      >
        <div className="flex items-center gap-2 min-w-0">
          <span
            className={`flex items-center justify-center w-6 h-6 rounded-md flex-shrink-0 ${
              lit === 'attention' ? 'bg-attention/10 text-attention'
                : lit === 'active' ? 'bg-active/10 text-active'
                  : 'bg-surface-hover/60 text-fg-faint'
            }`}
            aria-hidden
          >
            {icon}
          </span>
          <span className="text-[11px] uppercase tracking-wider text-fg-muted truncate">{label}</span>
        </div>

        <span
          ref={pulseRef}
          className={`text-3xl font-semibold tabular-nums leading-none mt-2.5 ${
            lit === 'attention' ? 'text-attention' : lit === 'active' ? 'text-active' : 'text-fg'
          }`}
          data-testid={`${testId}-value`}
        >
          {value}
        </span>

        {/* Reserved whether or not there is a sub-line, so a tile that gains one
            later does not grow taller than its neighbours mid-session. */}
        <span className="text-[11px] text-fg-muted truncate mt-1.5 min-h-[15px]">{sub ?? ''}</span>
      </div>
    </Tooltip>
  );
}

function MonitorSummaryCardsInner({ rows }: { rows: MonitorSessionRow[] }) {
  const { t } = useLingui();
  // `summarize` is a full pass over every row with two Set allocations, and this
  // component re-renders with its parent - including for parent state that has
  // nothing to do with rows (the grid's column count on resize, the row context
  // menu opening). Memoized on `rows`, whose identity is now stable across an
  // unchanged snapshot push.
  const { counts, projectCount, oldestNeedsYouSince, workingProjectCount, lastActiveAt } =
    useMemo(() => summarize(rows), [rows]);

  // Each tile's sub-line as one whole message, around the relative time or count it reports.
  let idleSub: string | undefined;
  if (oldestNeedsYouSince !== null) {
    const when = formatRelativeTime(oldestNeedsYouSince);
    idleSub = t`longest since ${when}`;
  }
  let activeSub: string | undefined;
  if (workingProjectCount > 0) {
    activeSub = plural(workingProjectCount, { one: 'across # project', other: 'across # projects' });
  } else if (lastActiveAt !== null) {
    const when = formatRelativeTime(lastActiveAt);
    activeSub = t`last active ${when}`;
  }
  const finishedCount = counts.finished;
  const projectsSub = finishedCount > 0
    ? plural(finishedCount, { one: '# recently finished', other: '# recently finished' })
    : t`with a live session`;

  return (
    <div className="flex flex-wrap gap-2 px-4 pt-3" data-testid="monitor-summary">
      {/* Labels use the app's own activity words (idle / active), the same ones
          the sidebar dots and board cards speak. */}
      <SummaryTile
        label={t({ message: 'Idle', context: 'Agent status' })}
        icon={<ActivityMark mark="agent-idle" size={15} />}
        value={counts['needs-you']}
        // The count alone always prompts "for how long?"; answer it here.
        sub={idleSub}
        tone="attention"
        testId="monitor-summary-needs-you"
        tip={t`Agents waiting on a response from you, across every project in view`}
      />
      <SummaryTile
        label={t({ message: 'Active', context: 'Agent status' })}
        // The working mark animates by default. At zero there is nothing in flight
        // to animate, so freeze it rather than have an idle machine's chrome keep
        // moving. Same conditional the lucide spinner this replaced used.
        //
        // BOTH motion classes, deliberately. `agent-working` moved from `.kng-march`
        // to `.kng-spin` upstream, so naming only one leaves the tile animating on
        // an idle machine. Naming both means a future upstream flip in either
        // direction stays frozen here. (The chip's `.kng-blink` is not listed
        // because this tile only ever renders the ring.)
        //
        // The `!` is load-bearing, not defensive. `ActivityMark` imports the packaged
        // `activity.css` straight from node_modules, so `.kng-spin { animation: ... }`
        // lands UNLAYERED, while `@import "tailwindcss"` compiles every utility into
        // `@layer utilities` - and an unlayered author rule beats a layered one at any
        // specificity. Without `!important` this override loses the cascade outright
        // and silently does nothing, which is how the tile spun at zero for both the
        // `.kng-march` era and the first cut of this widening. Only importance, which
        // outranks layering, wins here. Pinned red-green in tests/ui/agent-monitor.spec.ts.
        icon={(
          <ActivityMark
            mark="agent-working"
            size={15}
            className={
              counts.working > 0
                ? ''
                : '[&_.kng-march]:[animation:none]! [&_.kng-spin]:[animation:none]!'
            }
          />
        )}
        value={counts.working}
        // At zero the tile would otherwise sit under a blank line, which reads as
        // missing data rather than as a quiet machine. "last active 18 minutes ago"
        // answers the question a zero always raises, in the same relative-time
        // phrasing the Idle tile and the cards already use.
        sub={activeSub}
        tone="active"
        testId="monitor-summary-working"
        tip={t`Agents actively running right now, across every project in view`}
      />
      {/* "Paused or waiting to start", not "suspended or queued": the user-facing
          control is Pause/Resume, and "suspended" is internal status vocabulary
          they never see anywhere else in the app. */}
      <SummaryTile
        label={t({ message: 'Paused', context: 'Agent status' })}
        icon={<ActivityMark mark="agent-paused" size={15} />}
        value={counts.idle}
        sub={counts.idle > 0 ? t`paused or waiting to start` : undefined}
        testId="monitor-summary-idle"
        tip={t`Sessions you paused, plus any queued waiting for a free slot`}
      />
      <SummaryTile
        label={t`Projects`}
        icon={<FolderGit2 size={14} />}
        value={projectCount}
        sub={projectsSub}
        testId="monitor-summary-projects"
        tip={t`Projects in view with at least one live session`}
      />
    </div>
  );
}

// Memoized on `rows`: MonitorBody re-renders for its own resize and menu state,
// neither of which changes the summary.
export const MonitorSummaryCards = memo(MonitorSummaryCardsInner);
