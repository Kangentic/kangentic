/**
 * The report a Design agent's resume sends when the agent turns it down: the
 * stored conversation passed every check before the spawn (the same agent, the
 * same place, its history file found), and the agent still exited or said it
 * has no such conversation. The start then goes on fresh, so the person loses
 * only the conversation, and without this nothing tells us that an agent's
 * resume by id stopped working.
 *
 * A fixed `info` message, tagged with the agent's adapter name, the cause and
 * where it ran, never an id, a path or the agent's text. Sent once per tag set
 * per run.
 */

import { reportHandledMessage } from '../analytics/error-reporting';

/** `exited`: the resumed agent ended before it took a message. `no_conversation`: it said the id names none. */
export type DesignAgentResumeCause = 'exited' | 'no_conversation';

export interface DesignAgentResumeRejected {
  agent: string;
  cause: DesignAgentResumeCause;
  /** `local`, or the kind of place its CLI runs (`wsl`, `ssh`). */
  place: string;
}

const sent = new Set<string>();

export function reportDesignAgentResumeRejected(report: DesignAgentResumeRejected): void {
  const key = `${report.agent}|${report.cause}|${report.place}`;
  if (sent.has(key)) return;
  try {
    if (reportHandledMessage(
      'Design agent resume rejected',
      { agent: report.agent, resume_cause: report.cause, cli_place: report.place },
      ['design-agent-resume-rejected', report.agent, report.cause, report.place],
    )) sent.add(key);
  } catch {
    // report-ok: telemetry never disturbs the fresh start that follows a rejected resume
  }
}

/** For tests: forget what this run sent. */
export function resetDesignAgentResumeReports(): void {
  sent.clear();
}
