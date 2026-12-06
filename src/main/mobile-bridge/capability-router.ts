import { NOT_GRANTED_ERROR_CODE, type CapabilityRequestMessage, type CapabilityResponseMessage, type CapabilityVerb } from '@kangentic/protocol';
import type { BridgeSession } from './session/bridge-session';
import { createChokepointReporter } from '../analytics/handled-report';

/**
 * The refusal of a verb the device's grant does not include. The `code` lets
 * the phone drop the verb from its copy of the grant and show nothing, which
 * matters when a tap raced a narrowing the phone had not heard of yet.
 */
export function notGrantedResponse(request: CapabilityRequestMessage): CapabilityResponseMessage {
  return {
    type: 'capability-response',
    requestId: request.requestId,
    ok: false,
    error: `Device is not authorized for verb: ${request.verb}`,
    code: NOT_GRANTED_ERROR_CODE,
  };
}

/**
 * One report per defect a phone verb's handler throws (14 verbs). The verb is a
 * fixed protocol word. Refusals (`RefusalError`), aborts, the network and a quit
 * are skipped by the reporter.
 */
export const mobileVerbReporter = createChokepointReporter('mobile_verb');

export type CapabilityHandler = (
  request: CapabilityRequestMessage,
  session: BridgeSession,
) => Promise<CapabilityResponseMessage> | CapabilityResponseMessage;

/**
 * Deny-by-default dispatch of inbound capability-request messages,
 * checked against the SESSION's own capability set (bound at pairing time
 * and adjustable per-device afterward via the roster), never a global
 * allowlist. A verb absent from the session's set is refused before a
 * handler is even looked up.
 *
 * Phase 1 ships this router and the authorization check only. No verb
 * handler is registered here - the handlers that actually touch
 * SessionManager, repositories, DiffService, or the activity engine are
 * Phase 2 (data feeds & interactive control, per the research doc's
 * phasing). An unregistered (but authorized) verb fails closed with a
 * clear "no handler" error rather than doing nothing silently.
 */
export class CapabilityRouter {
  private readonly handlers = new Map<CapabilityVerb, CapabilityHandler>();

  register(verb: CapabilityVerb, handler: CapabilityHandler): void {
    this.handlers.set(verb, handler);
  }

  unregister(verb: CapabilityVerb): void {
    this.handlers.delete(verb);
  }

  async dispatch(request: CapabilityRequestMessage, session: BridgeSession): Promise<CapabilityResponseMessage> {
    if (!session.capabilities.has(request.verb)) return notGrantedResponse(request);

    const handler = this.handlers.get(request.verb);
    if (!handler) {
      return { type: 'capability-response', requestId: request.requestId, ok: false, error: `No handler registered for verb: ${request.verb}` };
    }

    // Read before the handler's first await: dispatch runs in the tick the
    // frame arrived in, so this is the dial the request came in on. A slow
    // handler can outlast a forced redial, which mints the next dial's id.
    const arrivalDialId = session.relayDialId;
    try {
      return await handler(request, session);
    } catch (error) {
      // The phone gets the message; Sentry gets a defect, tagged with the verb
      // and with the relay dial it arrived on, so the event can be joined to
      // the relay's log of that dial. The dial id stays out of the latch key.
      mobileVerbReporter.report(error, {
        tags: { verb: request.verb },
        correlationTags: arrivalDialId ? { relay_dial_id: arrivalDialId } : undefined,
      });
      return {
        type: 'capability-response',
        requestId: request.requestId,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
