/**
 * What a Design agent is told (#1370 [62]): it draws, and never touches code.
 *
 * An agent whose CLI takes system prompt text gets it there (`CommandOptions.systemPrompt`).
 * Any other gets it in the first message it is sent, so the start notes the session here and
 * the delivery takes the note off once that message is in. Every later message carries the
 * one-line reminder.
 */

/**
 * The signed-off wording. It rides a command line as one quoted argument, joined to one line,
 * so it holds no double quote, backtick, `$`, `%`, `!` or backslash
 * (`tests/unit/claude-browser-policy.test.ts`).
 */
export const DESIGN_AGENT_PROMPT = [
  'You are the Design agent for this task. You only draw.',
  'Never write or change code. The task\'s own agent does that. If a note asks for a change, draw it.',
  'Start from the app\'s page as it is, change a copy, and save it with kangentic_artifact_save. Only a board whose options differ in which screens or steps exist is drawn as a wireframe.',
  'The owner is watching and waiting. The sooner a right drawing is saved the better, so spend no time that can be avoided.',
  'If a note names another project, look there with the kangentic tools. Read only.',
].join('\n');

/** The line in every message to a Design agent that already has the prompt. */
export const DESIGN_AGENT_REMINDER = 'You only draw. Never write or change code.';

/** Design agent sessions whose CLI took no system prompt, until their first message is in. */
const unbriefedSessions = new Set<string>();

/** The session's first message has to carry the whole prompt. */
export function briefInFirstMessage(sessionId: string): void {
  unbriefedSessions.add(sessionId);
}

/** The session's first message is in, or the session is gone. */
export function forgetBriefing(sessionId: string): void {
  unbriefedSessions.delete(sessionId);
}

/** What a message to this Design agent session says about its job. */
export function designAgentBrief(sessionId: string): string {
  return unbriefedSessions.has(sessionId) ? DESIGN_AGENT_PROMPT : DESIGN_AGENT_REMINDER;
}
