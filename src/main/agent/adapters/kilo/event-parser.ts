import { AgentTool, EventType, IdleReason } from '../../../../shared/types';
import type { SessionEvent, SessionStartReport } from '../../../../shared/types';

/**
 * Kilo's plan follow-up question, asked after a plan agent's `plan_exit` saved
 * the plan (`kilocode/plan-followup.ts` at v7.8.40): "Ready to implement?". Its
 * answer, not the `plan_exit` call, is the plan's approval.
 */
export const KILO_PLAN_FOLLOWUP_QUESTION_KEY = 'plan.followup.question';

/**
 * The follow-up answers that implement the plan. "Continue here" switches the
 * session to the Code agent and sends "Implement the plan above."; "Start new
 * session" opens a new Code session with the plan, which the TUI moves to
 * (followed through `parseKiloSessionStart`). "Keep refining" and a typed
 * answer stay in Plan, so they approve nothing.
 */
const KILO_PLAN_IMPLEMENT_ANSWER_KEYS: ReadonlySet<string> = new Set([
  'plan.followup.answer.continue',
  'plan.followup.answer.newSession',
]);

/** Kilo's session ids: `ses_` and 26 letters and digits, measured on 7.8.40. */
const KILO_SESSION_ID = /^ses_[A-Za-z0-9]{8,64}$/;

/**
 * One line of the shared activity plugin's output, as Kilo's session reads it.
 * The plugin passes on what it is told and judges nothing, so Kilo's own
 * meanings are read here:
 *
 * - A `prompt` names the primary agent it went to (`agent`). Plan mode is
 *   Kilo's `plan` agent, so the line reports `planMode`, which lets a move
 *   across the plan boundary restart the session in the destination's agent
 *   (`statedPermissionModeWinsOnResume`).
 * - The plan follow-up's wait (`questionKey`) is a plan approval, and an answer
 *   that implements the plan is reported as the plan exit's completion
 *   (`AgentTool.ExitPlanMode` on a ToolEnd), the event that moves the card to
 *   the column's plan exit target and stamps the turn's restart.
 *
 * The plugin's extra fields (`agent`, `questionKey`, `answerKey`) are dropped
 * once read.
 */
export function parseKiloEvent(line: string): SessionEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    // report-ok: a line cut short mid-write is skipped; the plugin writes the next one whole.
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const { agent, questionKey, answerKey, ...rest } = parsed as Record<string, unknown>;
  const event = rest as unknown as SessionEvent;

  if (event.type === EventType.Prompt && typeof agent === 'string' && agent.length > 0) {
    return { ...event, planMode: agent === 'plan' };
  }
  if (questionKey !== KILO_PLAN_FOLLOWUP_QUESTION_KEY) return event;
  if (event.type === EventType.Idle && event.detail === IdleReason.Permission) {
    return { ...event, waitKind: 'approval' };
  }
  if (
    event.type === EventType.Notification
    && event.detail === 'question.replied'
    && typeof answerKey === 'string'
    && KILO_PLAN_IMPLEMENT_ANSWER_KEYS.has(answerKey)
  ) {
    return { ts: event.ts, type: EventType.ToolEnd, tool: AgentTool.ExitPlanMode, detail: answerKey };
  }
  return event;
}

/**
 * A `session_start` line's session (`statusFile.parseSessionStart`). The plugin
 * writes one for every root session Kilo creates, and a launch's first is the
 * id already captured, so any later one is the TUI moving to a new session: the
 * plan follow-up's "Start new session", or the user's own `/new`. With
 * `sessionId.followsSessionStartMoves` the session's id follows it, so a resume
 * reopens the conversation the user was in. A switch to an existing session
 * from Kilo's session list creates none, so it is not followed.
 */
export function parseKiloSessionStart(hookContext: string): SessionStartReport | null {
  let payload: unknown;
  try {
    payload = JSON.parse(hookContext);
  } catch {
    // report-ok: a hook context that is not JSON names no session.
    return null;
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  const sessionId = (payload as Record<string, unknown>).sessionID;
  if (typeof sessionId !== 'string' || !KILO_SESSION_ID.test(sessionId)) return null;
  return { agentSessionId: sessionId, movesConversation: true, inBackgroundSession: false };
}
