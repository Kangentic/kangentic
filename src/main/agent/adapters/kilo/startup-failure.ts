/**
 * What Kilo prints when a launch fails, read off its final output.
 *
 * There is no `identifyUserSetupFailure`: Kilo ships as a compiled binary whose
 * strings cannot be read out, and no sign-in failure was measured. Its gateway
 * runs free models with no sign-in, so a launch rarely fails for want of one.
 */
import { finalLinesOf } from '../../shared/user-setup-failure';
import { KILO_SESSION_ID_SOURCE } from './session-id';

/**
 * The start of the line Kilo CLI 7.8.40 prints for `kilo --session <id>` of a
 * session its database has no row for, then exits 1 about 3 s in, before the
 * alternate screen (measured in a ConPTY through cmd.exe against a scratch `kilo.db`).
 */
const RESUME_MISS_LEAD = 'Error: Session not found: ';
/** The lead with its id captured, as a whole line. The lead holds no regex metacharacter. */
const RESUME_MISS = new RegExp(`^${RESUME_MISS_LEAD}(${KILO_SESSION_ID_SOURCE})$`);

/** See `AgentAdapter.namesMissingConversation`. The refusal, for this id, as a whole line. */
export function kiloNamesMissingConversation(finalOutput: string, agentSessionId: string): boolean {
  const expected = `${RESUME_MISS_LEAD}${agentSessionId}`;
  return finalLinesOf(finalOutput).some((line) => line === expected);
}

/**
 * See `AgentAdapter.describeStartupFailure`. Kilo exits at launch on a missing
 * session and its shell stays, so without a sentence the card goes quiet.
 */
export function describeKiloStartupFailure(finalOutput: string, _exitCode: number): string | null {
  const resumeMiss = finalLinesOf(finalOutput).map((line) => RESUME_MISS.exec(line)).find((match) => match !== null);
  if (!resumeMiss) return null;
  return `Kilo CLI found no session to resume (${resumeMiss[1].slice(0, 12)}). Its database was cleared or moved. `
    + 'Move the task to To Do and back to start fresh.';
}
