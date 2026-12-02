import type { ReactNode } from 'react';
import { CircleCheck, GitPullRequest, CircleX } from 'lucide-react';
import { Plural, useLingui } from '@lingui/react/macro';
import { plural } from '@lingui/core/macro';
import { formatCost, formatSpan, formatSpanCompact } from '../../../../utils/format-session';
import { formatTokenCount } from '../../../../utils/format-tokens';
import { formatDateTime, formatMonthDay, formatMonthDayTime } from '../../../../lib/datetime';
import { prStatePresentation } from '../../../../lib/pr-state';
import { Tooltip } from '../../../Tooltip';
import { useLinkOpener } from '../../../../hooks/useLinkOpener';
import { ArtifactsChip } from '../../../artifacts/ArtifactsChip';
import { elapsedMsOf } from './report-parts';
import type { Task, TaskReport } from '../../../../../shared/types';

/**
 * The strip under a completed task's header: when it ran, how long the agent
 * worked and how long it waited on you, what it changed, its pull request and
 * its cost, then whether the agent ended cleanly. A task with no recorded
 * activity intervals shows Agent runtime in place of Active and Waiting.
 *
 * Always one row. A container query on the strip gives ground in a fixed
 * order, each step keeping what it hides in a tooltip:
 *  1. under 1020px, Started and Ended drop their time;
 *  2. under 880px, the separators tighten, and Changes drops its file count
 *     and Pull request its state;
 *  3. under 760px, the status keeps its icon only (the label stays in the
 *     accessible name);
 *  4. under 680px, Started and Ended drop out, and Elapsed carries the span;
 *  5. under 560px, Elapsed, Active and Waiting show whole minutes.
 * Measured with every metric present, each step needs 1009, 865, 731, 668 and
 * 540px. A task window can be scaled to about 520px.
 * Every class is a complete literal, since Tailwind reads source text.
 *
 * Changes reads git when the task's whole change resolved to one range
 * (`gitTotals`): what landed, not the figure stored while the run worked,
 * which counted uncommitted edits and missed later commits. Without a range
 * it shows the stored figure.
 */
export function CompletedHeaderStrip({ task, report, gitTotals }: {
  task: Task;
  report: TaskReport;
  gitTotals?: { insertions: number; deletions: number; filesChanged: number } | null;
}) {
  const { t } = useLingui();
  // A completed task has no session, so its links open in the default browser
  // on either click; the tip still says where.
  const linkOpener = useLinkOpener(task.id);
  const { summary, activity } = report;
  const elapsedMs = elapsedMsOf(report);
  const changeFigures = gitTotals
    ? { linesAdded: gitTotals.insertions, linesRemoved: gitTotals.deletions, filesChanged: gitTotals.filesChanged }
    : summary;
  const hasChanges = changeFigures !== null && (changeFigures.linesAdded > 0 || changeFigures.linesRemoved > 0 || changeFigures.filesChanged > 0);
  const prLabel = prStatePresentation(task.pr_state).label;
  const exitedWithError = summary?.exitCode != null && summary.exitCode !== 0;
  const exitCode = summary?.exitCode;
  const statusLabel = exitedWithError ? t`Exited (${exitCode})` : t({ message: 'Completed', context: 'task status' });

  const metrics: Metric[] = [];
  if (report.startedAt) metrics.push({ key: 'started', label: t({ message: 'Started', context: 'completed task metric' }), value: <MomentValue value={report.startedAt} />, wideOnly: true });
  if (report.endedAt) metrics.push({ key: 'ended', label: t({ message: 'Ended', context: 'completed task metric' }), value: <MomentValue value={report.endedAt} />, wideOnly: true });
  if (elapsedMs !== null && report.startedAt && report.endedAt) {
    const startedText = formatDateTime(report.startedAt);
    const endedText = formatDateTime(report.endedAt);
    const elapsedText = formatSpan(elapsedMs);
    metrics.push({
      key: 'elapsed',
      label: t({ message: 'Elapsed', context: 'completed task metric' }),
      value: <SpanValue milliseconds={elapsedMs} />,
      tip: t`${elapsedText}, ${startedText} to ${endedText}`,
    });
  }
  if (activity) {
    const activeText = formatSpan(activity.activeMs);
    const waitingText = formatSpan(activity.waitingMs);
    const runningText = formatSpan(activity.activeMs + activity.waitingMs);
    const approvalText = formatSpan(activity.approvalMs);
    metrics.push({
      key: 'active',
      label: t({ message: 'Active', context: 'completed task metric' }),
      value: <SpanValue milliseconds={activity.activeMs} />,
      tip: t`${activeText} working, out of ${runningText} with an agent running`,
    });
    metrics.push({
      key: 'waiting',
      label: t({ message: 'Waiting', context: 'completed task metric' }),
      value: <SpanValue milliseconds={activity.waitingMs} />,
      tip: activity.approvalMs > 0
        ? t`${waitingText} waiting on you, ${approvalText} of it on an approval`
        : t`${waitingText} waiting on you`,
    });
  } else if (summary && summary.durationMs > 0) {
    metrics.push({ key: 'agent-runtime', label: t({ message: 'Agent runtime', context: 'completed task metric' }), value: formatSpan(summary.durationMs) });
  }
  if (hasChanges && changeFigures) {
    const linesAdded = changeFigures.linesAdded;
    const linesRemoved = changeFigures.linesRemoved;
    const filesChanged = changeFigures.filesChanged;
    metrics.push({
      key: 'changes',
      label: t({ message: 'Changes', context: 'completed task metric' }),
      value: (
        <>
          <Tooltip label={t`${plural(linesAdded, { one: '# line added', other: '# lines added' })}`}>
            <span className="text-green-400/80">+{formatTokenCount(changeFigures.linesAdded)}</span>
          </Tooltip>
          <Tooltip label={t`${plural(linesRemoved, { one: '# line removed', other: '# lines removed' })}`}>
            <span className="text-red-400/80">-{formatTokenCount(changeFigures.linesRemoved)}</span>
          </Tooltip>
          {changeFigures.filesChanged > 0 && (
            <span className="hidden text-[13px] font-normal text-fg-muted @[880px]:inline"><Plural value={filesChanged} one="# file" other="# files" /></span>
          )}
        </>
      ),
      tip: changeFigures.filesChanged > 0 ? t`${plural(filesChanged, { one: '# file changed', other: '# files changed' })}` : undefined,
    });
  }
  if (task.pr_number != null) {
    const prUrl = task.pr_url;
    const prNumber = task.pr_number;
    metrics.push({
      key: 'pull-request',
      label: t({ message: 'Pull request', context: 'completed task metric' }),
      value: (
        <>
          {prUrl ? (
            <Tooltip label={prLabel ? t`PR #${prNumber} (${prLabel})` : t`PR #${prNumber}`} rows={linkOpener.rows}>
              <button
                type="button"
                onClick={(event) => linkOpener.open(prUrl, event)}
                className="inline-flex items-center gap-[5px] rounded text-purple-400 hover:underline focus:outline-none focus-visible:ring-1 focus-visible:ring-accent"
              >
                <GitPullRequest size={14} />
                #{task.pr_number}
              </button>
            </Tooltip>
          ) : (
            <Tooltip label={prLabel ? t`PR #${prNumber} (${prLabel})` : ''}>
              <span className="inline-flex items-center gap-[5px] text-purple-400">
                <GitPullRequest size={14} />#{task.pr_number}
              </span>
            </Tooltip>
          )}
          {prLabel && <span className="hidden text-[13px] font-normal capitalize text-fg-muted @[880px]:inline">{prLabel}</span>}
        </>
      ),
    });
  }
  // The task's artifacts, after its pull request: a count that opens the same
  // menu as its card did (one artifact opens on the click). About 40px wide,
  // so the narrowing steps above hold with it.
  if ((task.artifacts?.length ?? 0) > 0) {
    metrics.push({
      key: 'artifacts',
      label: t({ message: 'Artifacts', context: 'completed task metric' }),
      value: <ArtifactsChip task={task} variant="metric" testId="completed-artifacts" />,
    });
  }
  if (summary && summary.totalCostUsd > 0) metrics.push({ key: 'cost', label: t({ message: 'Cost', context: 'completed task metric' }), value: formatCost(summary.totalCostUsd) });

  return (
    <div className="@container flex-shrink-0 border-b border-edge" data-testid="completed-header-strip">
      <div className="flex items-center overflow-hidden px-4 py-[11px]">
        {metrics.map((metric, index) => (
          <Tooltip key={metric.key} label={metric.tip ?? ''}>
            <div
              className={`${metric.wideOnly ? 'hidden @[680px]:flex' : 'flex'} min-w-0 flex-shrink-0 flex-col gap-[3px] ${
                index < metrics.length - 1 ? 'mr-3 border-r border-edge pr-3 @[880px]:mr-4 @[880px]:pr-4' : ''
              }`}
              data-testid={`completed-metric-${metric.key}`}
            >
              <span className="text-[11px] text-fg-muted">{metric.label}</span>
              <span className="flex items-center gap-1.5 whitespace-nowrap text-[15px] font-semibold tabular-nums text-fg">{metric.value}</span>
            </div>
          </Tooltip>
        ))}
        <Tooltip label={statusLabel}>
          <span
            className={`ml-auto flex flex-shrink-0 items-center gap-[5px] whitespace-nowrap pl-4 text-xs ${exitedWithError ? 'text-red-400' : 'text-green-400'}`}
            aria-label={statusLabel}
            data-testid="completed-status"
          >
            {exitedWithError ? <CircleX size={14} /> : <CircleCheck size={14} />}
            <span className="hidden @[760px]:inline" aria-hidden="true">{statusLabel}</span>
          </span>
        </Tooltip>
      </div>
    </div>
  );
}

interface Metric {
  key: string;
  label: string;
  value: ReactNode;
  /** What a narrow strip hides from the value, kept as the metric's tooltip. */
  tip?: string;
  /** Dropped under 680px, where the strip keeps the figures and leaves the moments to Elapsed's tip. */
  wideOnly?: boolean;
}

/** A moment: date and time on a wide strip, the date alone on a narrow one, the full moment in the tip. */
function MomentValue({ value }: { value: string }) {
  return (
    <Tooltip label={formatDateTime(value)}>
      <span>
        <span className="hidden @[1020px]:inline">{formatMonthDayTime(value)}</span>
        <span className="@[1020px]:hidden">{formatMonthDay(value)}</span>
      </span>
    </Tooltip>
  );
}

/** A span: two units on a strip of 560px or more, whole minutes below that, with the full span in the metric's tip. */
function SpanValue({ milliseconds }: { milliseconds: number }) {
  return (
    <span>
      <span className="hidden @[560px]:inline">{formatSpan(milliseconds)}</span>
      <span className="@[560px]:hidden">{formatSpanCompact(milliseconds)}</span>
    </span>
  );
}
