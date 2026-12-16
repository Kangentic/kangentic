/**
 * The one report a failed Publish sends: it ended with no link while waiting on
 * the Design agent's publish tool (`no-link` or `timed-out`), or because the agent
 * died under it (`agent-exited`, never a stop someone asked for). The Publish reads
 * its link out of that tool's result (Claude's `Artifact` tool, through its
 * PostToolUse hook), a contract no test of ours can run, so a change to the
 * tool's name, its input or its result shows here first.
 *
 * A fixed `info` message, tagged with the failure, the agent's adapter name and
 * what the session's publish tool did (`publish_tool`), never a link, a title or
 * the agent's text. Sent once per tag set per run.
 */

import { reportHandledMessage } from '../../analytics/error-reporting';
import type { ArtifactPublishFailure } from '../../../shared/types';

/**
 * What the session's publish tool did while the Publish waited. `no_link`: it ran
 * a publish and its result carried no link. `unrecognised_link`: its result
 * carried links, none to a platform Kangentic knows. `unfinished`: it made a page
 * and did not upload all of it. `not_seen`: no result of a publish reached us.
 */
export type PublishToolOutcome = 'no_link' | 'unrecognised_link' | 'unfinished' | 'not_seen';

export interface PublishWithoutLinkReport {
  failure: Extract<ArtifactPublishFailure, 'no-link' | 'timed-out' | 'agent-exited'>;
  /** The Design agent's adapter name, or `unknown` once its session is gone. */
  agent: string;
  publishTool: PublishToolOutcome;
}

const sent = new Set<string>();

export function reportPublishWithoutLink(report: PublishWithoutLinkReport): void {
  const key = `${report.failure}|${report.agent}|${report.publishTool}`;
  if (sent.has(key)) return;
  try {
    if (reportHandledMessage(
      'Artifact publish ended with no link',
      { publish_failure: report.failure, agent: report.agent, publish_tool: report.publishTool },
      ['artifact-publish-no-link', report.failure, report.agent, report.publishTool],
    )) sent.add(key);
  } catch {
    // report-ok: telemetry never disturbs the Publish's own end, which the view already shows
  }
}

/** For tests: forget what this run sent. */
export function resetPublishWithoutLinkReports(): void {
  sent.clear();
}
