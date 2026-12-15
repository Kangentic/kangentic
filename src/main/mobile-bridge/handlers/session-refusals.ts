import {
  SESSION_STARTING_ERROR_CODE,
  UNKNOWN_SESSION_ERROR_CODE,
  UPLOAD_NOT_ON_HOST_ERROR_CODE,
  type CapabilityErrorCode,
  type CapabilityRequestMessage,
  type CapabilityResponseMessage,
  type JsonValue,
} from '@kangentic/protocol';
import type { Session } from '../../../shared/types';
import { isLiveSessionStatus } from '../../../shared/sessions/session-liveness';
import { AGENT_STARTING_REFUSAL } from '../../held-messages/send-target';
import type { PasteUploadsOutcome } from '../uploads/paste-uploads';

/**
 * A refusal the phone shows by its code, one plain line per code, never by
 * parsing `error`. Returned rather than thrown: the router turns a throw into
 * a response with `error` only (capability-router.ts), which would drop it.
 * `payload` is for a code whose refusal carries detail (`unsaved-work`).
 */
export function refuseWithCode(request: CapabilityRequestMessage, code: CapabilityErrorCode, error: string, payload?: JsonValue): CapabilityResponseMessage {
  return { type: 'capability-response', requestId: request.requestId, ok: false, error, code, ...(payload !== undefined ? { payload } : {}) };
}

/**
 * Refusals for a request whose session is gone. The phone reads `code`, never
 * `error`, and its error reporter drops `error` by design, so a refusal
 * without the code cannot say which one fired (Sentry MOBILE-C). `error` keeps
 * its text for phones that predate the code.
 */

/** The session id names no registry row. */
export function unknownSessionRefusal(request: CapabilityRequestMessage, sessionId: string): CapabilityResponseMessage {
  return { type: 'capability-response', requestId: request.requestId, ok: false, error: `No such session: ${sessionId}`, code: UNKNOWN_SESSION_ERROR_CODE };
}

/**
 * The row exists but has no PTY to write to. A `suspended` or `exited` row is a
 * session that ended, so it carries the unknown-session code. A `queued` row is
 * still coming, and a `running` row whose PTY a kill just nulled has not ended
 * as far as its row says, so neither tells the phone the session is gone.
 */
export function notAcceptingInputRefusal(request: CapabilityRequestMessage, session: Pick<Session, 'id' | 'status'>): CapabilityResponseMessage {
  const refusal: CapabilityResponseMessage = { type: 'capability-response', requestId: request.requestId, ok: false, error: `Session is not accepting input (not running): ${session.id}` };
  if (!isLiveSessionStatus(session.status)) {
    refusal.code = UNKNOWN_SESSION_ERROR_CODE;
  }
  return refusal;
}

/**
 * The session's shell runs and its agent has not shown it started, so text typed now would be lost, and this request
 * cannot be held for it: it carries or pastes files, or the session has no task. A phone that predates the code shows
 * `error`.
 */
export function sessionStartingRefusal(request: CapabilityRequestMessage): CapabilityResponseMessage {
  return refuseWithCode(request, SESSION_STARTING_ERROR_CODE, AGENT_STARTING_REFUSAL);
}

/**
 * The refusal for a paste of uploads that did not happen, or null when it did. Shared by the `paste` action and
 * `send-user-message`, so the two answer a failed paste in the same words.
 */
export function pasteOutcomeRefusal(request: CapabilityRequestMessage, outcome: PasteUploadsOutcome): CapabilityResponseMessage | null {
  switch (outcome.kind) {
    case 'pasted':
      return null;
    case 'paste-mode-off':
    case 'permission-prompt':
      // The agent has a prompt or dialog open, where nothing is pasted. One codeless refusal for both signals: the
      // phone keeps the upload to paste again.
      return { type: 'capability-response', requestId: request.requestId, ok: false, error: 'The agent has a prompt or dialog open; send the files once it closes' };
    case 'not-on-host':
      return refuseWithCode(request, UPLOAD_NOT_ON_HOST_ERROR_CODE, `The upload could not be copied to the session's host: ${outcome.reason}`);
  }
}
