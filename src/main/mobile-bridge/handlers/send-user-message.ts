import { isShellPaneSession } from '../../../shared/sessions/session-owner';
import {
  UPLOAD_NEEDS_LIVE_SESSION_ERROR_CODE,
  parseCapabilityRequestPayload,
  type CapabilityRequestMessage,
  type CapabilityResponseMessage,
  type JsonValue,
  type SendUserMessageResponsePayload,
} from '@kangentic/protocol';
import type { IpcContext } from '../../ipc/ipc-context';
import type { SubmitContentOptions } from '../../pty/terminal-submit';
import { holdTaskMessage } from '../../held-messages/held-messages';
import { isLiveSessionStatus } from '../../../shared/sessions/session-liveness';
import type { BridgeSession } from '../session/bridge-session';
import { mobileUploadStore, type UploadStore } from '../uploads/upload-store';
import { resolveFinishedUploads } from '../uploads/resolve-uploads';
import { pasteUploadsIntoSession } from '../uploads/paste-uploads';
import { handleSendPullRequestProblems } from './pull-request-checks';
import { notAcceptingInputRefusal, pasteOutcomeRefusal, refuseWithCode, sessionStartingRefusal, unknownSessionRefusal } from './session-refusals';

function deliveredResponse(request: CapabilityRequestMessage): CapabilityResponseMessage {
  const responsePayload: SendUserMessageResponsePayload = { delivered: true };
  return { type: 'capability-response', requestId: request.requestId, ok: true, payload: responsePayload as unknown as JsonValue };
}

export async function handleSendUserMessage(
  request: CapabilityRequestMessage,
  bridgeSession: Pick<BridgeSession, 'deviceId'>,
  context: IpcContext,
  store: UploadStore = mobileUploadStore,
): Promise<CapabilityResponseMessage> {
  const payload = parseCapabilityRequestPayload('send-user-message', request.payload);

  // Kangentic's own message, not the person's words: it names a task, and the
  // desktop writes it.
  if (payload.action === 'pull-request-problems') return handleSendPullRequestProblems(request, payload, context);

  const session = context.sessionManager.getSession(payload.sessionId);
  // A phone never sees a shell pane (#1302): its id is no session to a phone.
  if (!session || isShellPaneSession(session)) {
    return unknownSessionRefusal(request, payload.sessionId);
  }

  // Every upload is checked before anything is held or typed, so a refused id
  // leaves the session as it was.
  const uploadIds = payload.uploadIds ?? [];
  const resolved = uploadIds.length > 0
    ? resolveFinishedUploads(store, uploadIds, bridgeSession.deviceId, session.projectId)
    : null;
  if (resolved?.kind === 'refused') return refuseWithCode(request, resolved.code, resolved.error);

  // A suspended/queued/exited session stays in the registry with no PTY. The
  // paste below would drop every byte and fail on its evidence wait about 6 s
  // later, so it is never tried. A task's session holds the message for the
  // task's next agent instead, as the MCP send tool does: the phone's chat to
  // a paused task reaches the agent that resumes it. A Command Terminal or a
  // workflow's own agent (transient) has no task to hold it for.
  if (!context.sessionManager.isWritable(payload.sessionId)) {
    if (session.transient || !session.taskId || !session.projectId) {
      return notAcceptingInputRefusal(request, session);
    }
    // A held message is text the next agent's opening carries. A file pasted
    // into a prompt has no place there, so the phone dims its paperclip. A
    // queued session's terminal is moments away, so it gets the plain refusal
    // and the paperclip stays lit for the send that follows.
    if (resolved) {
      if (isLiveSessionStatus(session.status)) return notAcceptingInputRefusal(request, session);
      return refuseWithCode(request, UPLOAD_NEEDS_LIVE_SESSION_ERROR_CODE, 'Files can be sent only to a running agent');
    }
    // No caller ids: a person sent it, as from the desktop.
    const held = holdTaskMessage(context, {
      projectId: session.projectId,
      taskId: session.taskId,
      message: payload.text,
      // A session that has not ended (queued, or running with its terminal just gone) is the one the person wrote
      // to: it gets the message once it takes input.
      ...(isLiveSessionStatus(session.status) ? { sentToSession: session.id } : {}),
    });
    if (held.status === 'refused') {
      // The refusal's code is unchanged, since phones branch on it; the
      // reason says why nothing was held (a task in Done, a message too long).
      return { ...notAcceptingInputRefusal(request, session), error: held.error };
    }
    return deliveredResponse(request);
  }

  // The shell takes input seconds before the agent in it does. A paste now would land in nothing, or in a screen the
  // agent shows first, and the message would be lost (DESKTOP-7P). The phone waits 10 s for an answer, so the message
  // is held at once and pasted once the agent has started. An adapter with no start signal never reads as pending.
  if (context.sessionManager.agentStartPending(payload.sessionId)) {
    if (resolved || session.transient || !session.taskId || !session.projectId) return sessionStartingRefusal(request);
    const held = holdTaskMessage(context, {
      projectId: session.projectId,
      taskId: session.taskId,
      message: payload.text,
      sentToSession: session.id,
    });
    if (held.status === 'refused') {
      return { type: 'capability-response', requestId: request.requestId, ok: false, error: held.error };
    }
    return deliveredResponse(request);
  }

  // The same bracketed-paste delivery path the renderer's Browser-pane
  // "Send" affordance uses, not a raw sessionManager.write - this handles
  // drain, chunked write, and submission evidence rather than a bare
  // keystroke injection.
  // The person's own words, sent from the phone: a Text match on the user's
  // message reads them as theirs (#1078).
  const submit = (uploadPaste: Pick<SubmitContentOptions, 'leadingPackets' | 'bracketed'> = {}): Promise<void> =>
    context.terminalSubmit.submitContent(payload.sessionId, payload.text, { source: 'mobile-bridge', origin: 'person', ...uploadPaste });

  if (resolved) {
    // Each file is pasted as a desktop drop pastes it, one packet per path,
    // ahead of the text, and the one Enter after the text submits them all.
    const pasted = await pasteUploadsIntoSession(context, store, payload.sessionId, resolved.uploads, async (packets, bracketed) => {
      const leadingPackets = payload.text === '' ? packets : packets.map((packet, index) => (index === packets.length - 1 ? `${packet} ` : packet));
      await submit({ leadingPackets, bracketed });
    });
    return pasteOutcomeRefusal(request, pasted) ?? deliveredResponse(request);
  }

  await submit();

  return deliveredResponse(request);
}
