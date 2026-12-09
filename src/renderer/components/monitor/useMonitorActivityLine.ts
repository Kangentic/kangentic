import type { MonitorSessionRow } from '../../../shared/types';
import { activityLine, type ActivityLine } from '../board/activity-line';
import { useMinuteNow } from '../../utils/minute-clock';
import { useReasonStart } from '../../utils/activity-reason-start';
import { monitorLineInput } from './monitor-view-model';

/**
 * A Monitor row's Activity line, on the shared minute clock, naming a tool only
 * once it has settled. The table cell, the list row's Activity text and the
 * card glyph's tip all ask this one hook, so the three never word a session two
 * ways. Each surface calls it once per row.
 */
export function useMonitorActivityLine(row: MonitorSessionRow): { line: ActivityLine; now: number } {
  const now = useMinuteNow();
  const { startedAt, settled } = useReasonStart(row.sessionId, row.activityReason);
  return { line: activityLine(monitorLineInput(row, startedAt, settled), now), now };
}
