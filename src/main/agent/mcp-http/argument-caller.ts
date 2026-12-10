import { CALLER_ARGUMENT, parseArgumentCaller } from './caller-url';

/**
 * How one POST body on the `/mcp/caller-in-arguments` URL is routed.
 *
 * - `caller`: every `tools/call` in the body named the same project and caller session.
 * - `default`: the body holds no `tools/call` (`initialize`, `tools/list`, a notification), so it is
 *   answered for the default project with no caller.
 * - `refused`: a `tools/call` named no caller, or the calls named different ones. `ids` are the
 *   request ids to answer with an error.
 */
export type ArgumentCallerRouting =
  | { kind: 'caller'; projectId: string; callerSessionId: string }
  | { kind: 'default' }
  | { kind: 'refused'; ids: Array<string | number | null> };

export const ARGUMENT_CALLER_REFUSAL = 'Kangentic could not tell which task made this call.';

interface RpcMessage {
  id?: unknown;
  method?: unknown;
  params?: { arguments?: Record<string, unknown> };
}

function requestId(message: RpcMessage): string | number | null {
  return typeof message.id === 'string' || typeof message.id === 'number' ? message.id : null;
}

/**
 * Read and remove `CALLER_ARGUMENT` from every `tools/call` in `body`, which is changed in place so
 * no tool sees the field, and decide how the body is routed.
 */
export function takeArgumentCaller(body: unknown): ArgumentCallerRouting {
  const messages = (Array.isArray(body) ? body : [body]).filter(
    (message): message is RpcMessage => typeof message === 'object' && message !== null,
  );
  const calls = messages.filter((message) => message.method === 'tools/call');
  if (calls.length === 0) return { kind: 'default' };
  const callers = calls.map((call) => {
    const argumentsObject = call.params?.arguments;
    if (typeof argumentsObject !== 'object' || argumentsObject === null) return null;
    const value = argumentsObject[CALLER_ARGUMENT];
    delete argumentsObject[CALLER_ARGUMENT];
    return parseArgumentCaller(value);
  });
  const first = callers[0];
  const agreed = first !== null && callers.every((caller) => (
    caller !== null && caller.projectId === first.projectId && caller.callerSessionId === first.callerSessionId
  ));
  if (!agreed || !first) return { kind: 'refused', ids: calls.map(requestId) };
  return { kind: 'caller', projectId: first.projectId, callerSessionId: first.callerSessionId };
}
