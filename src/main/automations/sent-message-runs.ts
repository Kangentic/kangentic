import type { AutomationRunRepository } from '../db/repositories/automation-run-repository';
import type { InjectionReport } from '../transition-engine/terminal-submit-scheduler';
import { createChokepointReporter } from '../analytics/handled-report';

const sentMessageRunReporter = createChokepointReporter('sent_message_run');

/**
 * An enter message is recorded "Sent" (or "Sent with the move.") once it is
 * handed off, because the move cannot wait for it: it may wait out the agent's
 * turn. When it then never arrives, a later move cancelled it or the delivery
 * failed, and the run row would go on saying it was sent. This revises that
 * row from the delivery's own outcome, the way an exit row a newer move cut
 * off reads "interrupted - The move was superseded."
 *
 * The outcome can come before the runner has finished the row (a delivery that
 * fails at once), so a revision for a row not written yet or still `running`
 * is parked under its run id and written when the runner finishes it
 * (`applyParkedRevision`). A row that already ended another way (revised once,
 * failed, skipped) is left as it is: the first outcome stands. A row that is
 * never written leaves its revision parked until the cap drops it.
 */

/** The detail of an enter message a later move cancelled before it was sent. Read by agents: English. */
export const SUPERSEDED_BEFORE_SENT = 'The move was superseded before the message was sent.';
/** The same, once some of the message may have been typed. */
export const SUPERSEDED_WHILE_SENDING = 'The move was superseded while the message was being sent.';

const FAILED_FALLBACK = 'The message could not be delivered.';

interface RunRevision {
  status: 'failed' | 'interrupted';
  detail: string;
}

/** How many revisions wait for their rows at most. Oldest dropped first. */
const PARKED_REVISION_CAP = 50;
const parkedRevisions = new Map<string, RunRevision>();

/** What a delivery's outcome makes of its "Sent" row, or null to leave it. */
export function sentRunRevision(report: Pick<InjectionReport, 'outcome' | 'reason' | 'textReachedAgent'>): RunRevision | null {
  if (report.outcome === 'cancelled' || report.outcome === 'aborted') {
    return { status: 'interrupted', detail: report.textReachedAgent === false ? SUPERSEDED_BEFORE_SENT : SUPERSEDED_WHILE_SENDING };
  }
  if (report.outcome === 'failed') return { status: 'failed', detail: report.reason ?? FAILED_FALLBACK };
  return null;
}

/** Revise the run `runId` from its delivery's outcome, or park the revision until the row is finished. */
export function reviseSentRun(runs: AutomationRunRepository, runId: string, report: InjectionReport): void {
  const revision = sentRunRevision(report);
  if (revision !== null) writeRevision(runs, runId, revision);
}

function writeRevision(runs: AutomationRunRepository, runId: string, revision: RunRevision): void {
  try {
    if (runs.reviseOutcome(runId, revision.status, revision.detail) !== 'not_finished') return;
  } catch (error) {
    sentMessageRunReporter.report(error, { tags: { stage: 'revise' } });
    return;
  }
  parkedRevisions.delete(runId);
  parkedRevisions.set(runId, revision);
  if (parkedRevisions.size > PARKED_REVISION_CAP) {
    const oldest = parkedRevisions.keys().next().value;
    if (oldest !== undefined) parkedRevisions.delete(oldest);
  }
}

/** Write a revision that arrived before the runner finished row `runId`. Called right after it does. */
export function applyParkedRevision(runs: AutomationRunRepository, runId: string): void {
  const revision = parkedRevisions.get(runId);
  if (revision === undefined) return;
  parkedRevisions.delete(runId);
  try {
    runs.reviseOutcome(runId, revision.status, revision.detail);
  } catch (error) {
    sentMessageRunReporter.report(error, { tags: { stage: 'apply_parked' } });
  }
}

/**
 * Wrap a delivery's outcome handler so the outcome also revises run `runId`.
 * The repository is read only when an outcome revises the row.
 */
export function revisingSentRun(
  readRuns: () => AutomationRunRepository,
  runId: string | undefined,
  onOutcome: (report: InjectionReport) => void,
): (report: InjectionReport) => void {
  if (runId === undefined) return onOutcome;
  return (report) => {
    const revision = sentRunRevision(report);
    if (revision !== null) {
      let runs: AutomationRunRepository | null = null;
      try {
        runs = readRuns();
      } catch (error) {
        sentMessageRunReporter.report(error, { tags: { stage: 'read_runs' } });
      }
      if (runs !== null) writeRevision(runs, runId, revision);
    }
    onOutcome(report);
  };
}
