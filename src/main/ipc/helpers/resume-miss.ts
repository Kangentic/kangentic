import { agentRegistry } from '../../agent/agent-registry';
import { getProjectDb } from '../../db/database';
import { SessionRepository } from '../../db/repositories/session-repository';
import { hostOfRecord } from '../../remote/record-host';
import { lineageHadTurns, lineageTranscriptsMissing, resolveResumeLineage } from '../../transition-engine/resume-conversation-guard';
import type { IpcContext } from '../ipc-context';
import { withTaskLock } from '../task-lifecycle-lock';
import { handlerStepReporter } from './handler-step-report';

/**
 * A resume whose CLI said the conversation does not exist, and whose lineage
 * never had a turn, is a launch that never ran. Marking its record sends the next
 * start down the path a failed fresh launch takes: `assessResumeConversationWithEvidence`
 * answers `never-started`, and the lineage's prompt is replayed (`owedPromptOf`).
 * Without it the retry runs the same `--resume`, and the task stays paused across
 * every restart with its prompt undelivered.
 *
 * This does not need a mark on any earlier record. A launch 0.54.0 paused has none,
 * and the CLI's own words on this resume are what decide.
 *
 * The turns check stays, on the write and not only on the verdict: a moved project
 * prints the same line, and that mark would replay the prompt into a conversation
 * that ran. A miss with turns gets a mark of its own instead, and only when every
 * transcript the agent reported is confirmed missing (`conversation_missing_at`,
 * Sentry DESKTOP-7D): the next start is fresh with a recap. With a transcript on
 * disk, or none ever reported, it stays unmarked and resumes as before.
 *
 * Runs after the pause, because the report's read of the output is still pending
 * when the pause is accepted. It awaits that read itself: `mayRetryLaunch` returns
 * ahead of it on a session that is already a retry, and that failure is the one the
 * next Resume has to heal from. It takes the task lock, which the pause has released,
 * and a newer record means a person started the task in the gap, so that record
 * judges itself. Never throws: a report must not cost the listener its retry.
 *
 * A session on a host is left unmarked. Only the host shows that a conversation had turns: the evidence here is a
 * copy that can be empty or stale, and read as "no turns" it would replay the prompt into one that ran. It gets
 * its one retry instead (`host_retry`), because the retry's resume check asks the host itself
 * (`proveConversationGoneOnHost`) and starts fresh when the host proves the conversation gone.
 *
 * What it answers decides the retry (`agent-never-started` in `handlers/sessions.ts`):
 *
 * - `marked`: the next start is fresh, so the retry runs.
 * - `left_unmarked`: a miss this record still owns, kept unmarked because its lineage
 *   had turns and its transcript is not confirmed missing, or because of doubt (no
 *   adapter, no project path, no agent session id).
 *   On a resume, the retry would run the same `--resume` and get the same answer
 *   (DESKTOP-2M), so the task gets the notice instead. A fresh launch keeps its retry.
 * - `host_retry`: a miss on an SSH host, kept unmarked, whose retry runs: its check asks
 *   the host, so it is not the same `--resume` (DESKTOP-2M on a host, GitHub #970). A
 *   lineage that never reported a transcript path gives the host nothing to search, so
 *   its retry repeats the `--resume` once, then the notice shows.
 * - `not_a_miss`: no `conversation_missing`, a newer record that judges itself, or a
 *   read or write that threw. The listener decides as it always has.
 */
export type ResumeMissOutcome = 'marked' | 'left_unmarked' | 'host_retry' | 'not_a_miss';

export async function markResumeMiss(
  context: IpcContext,
  input: { sessionId: string; taskId: string; projectId: string },
): Promise<ResumeMissOutcome> {
  const { sessionId, taskId, projectId } = input;
  try {
    const outputClass = await context.sessionManager.launchOutputClass(sessionId);
    if (outputClass !== 'conversation_missing') return 'not_a_miss';
    const agentName = context.sessionManager.getSessionAgentName(sessionId);
    const adapter = agentName ? agentRegistry.get(agentName) : undefined;
    const projectPath = context.projectRepo.getById(projectId)?.path;
    return await withTaskLock(taskId, async (): Promise<ResumeMissOutcome> => {
      const sessionRepo = new SessionRepository(getProjectDb(projectId));
      const latest = sessionRepo.getLatestForTask(taskId);
      if (latest?.id !== sessionId) return 'not_a_miss';
      // Any doubt is read as turns, which leaves the record to resume as before. A host's session is doubt:
      // its turns are known only there, so it is not marked, and its retry asks the host.
      if (hostOfRecord(latest)) return 'host_retry';
      if (!adapter || !projectPath || !latest.agent_session_id) return 'left_unmarked';
      const { lineage } = resolveResumeLineage({
        taskRecords: sessionRepo.listForTaskNewestFirst(taskId),
        retiringRecordId: sessionId,
        resumedAgentSessionId: latest.agent_session_id,
      });
      const lineageParams = { adapter, agentSessionId: latest.agent_session_id, records: lineage, projectPath };
      if (lineageHadTurns(lineageParams)) {
        if (!(await lineageTranscriptsMissing(lineageParams))) {
          console.log(`[AGENT-LAUNCH] session=${sessionId.slice(0, 8)} resume found no conversation and the lineage has turns, so it stays unmarked and is not retried`);
          return 'left_unmarked';
        }
        sessionRepo.markConversationMissing(sessionId);
        console.log(`[AGENT-LAUNCH] session=${sessionId.slice(0, 8)} resume found no conversation and its transcript is gone, so the next start is fresh with a recap`);
        return 'marked';
      }
      sessionRepo.markLaunchFailed(sessionId);
      console.log(`[AGENT-LAUNCH] session=${sessionId.slice(0, 8)} resume found no conversation and the lineage has no turns, so the next start is fresh`);
      return 'marked';
    });
  } catch (error) {
    // The record stays unmarked, so the retry may run the same `--resume` and the task
    // can stay paused across restarts with its prompt undelivered.
    handlerStepReporter.report(error, { tags: { area: 'session_resume', step: 'resume_miss_mark' } });
    console.warn('[AGENT-LAUNCH] Could not mark a resume that found no conversation:', error);
    return 'not_a_miss';
  }
}
