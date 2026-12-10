/**
 * How a body on `/mcp/caller-in-arguments` is routed (`takeArgumentCaller`), and the URL helpers a
 * CLI with one shared MCP connection is wired with (`caller-url.ts`). A wrong answer here sends a
 * task's tool call to another task, or lets a tool see the reserved argument.
 */
import { describe, expect, it } from 'vitest';
import { takeArgumentCaller } from '../../src/main/agent/mcp-http/argument-caller';
import { callerInArgumentsUrl, callerOfSessionUrl, parseArgumentCaller } from '../../src/main/agent/mcp-http/caller-url';

function toolCall(id: number, callerArgument: unknown, extra: Record<string, unknown> = {}) {
  return {
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name: 'kangentic_get_current_task', arguments: { ...extra, kangentic_caller: callerArgument } },
  };
}

describe('takeArgumentCaller', () => {
  it('routes a call to the caller it names and removes the argument before any tool sees it', () => {
    const body = toolCall(1, 'proj-1/session-a', { note: 'kept' });
    expect(takeArgumentCaller(body)).toEqual({ kind: 'caller', projectId: 'proj-1', callerSessionId: 'session-a' });
    expect(body.params.arguments).toEqual({ note: 'kept' });
  });

  it('answers a body with no tool call for the default project', () => {
    expect(takeArgumentCaller({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).toEqual({ kind: 'default' });
    expect(takeArgumentCaller({ jsonrpc: '2.0', method: 'notifications/initialized' })).toEqual({ kind: 'default' });
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['no session', 'proj-1'],
    ['too many parts', 'proj-1/session-a/extra'],
    ['the shared segment as a project', 'caller-in-arguments/session-a'],
    ['not a string', 42],
  ])('refuses a call whose caller is %s', (_label, value) => {
    expect(takeArgumentCaller(toolCall(7, value))).toEqual({ kind: 'refused', ids: [7] });
  });

  it('refuses a call with no arguments object', () => {
    expect(takeArgumentCaller({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'x' } }))
      .toEqual({ kind: 'refused', ids: [3] });
  });

  it('routes a batch only when every call names the same caller', () => {
    const same = [toolCall(1, 'proj-1/session-a'), toolCall(2, 'proj-1/session-a')];
    expect(takeArgumentCaller(same)).toEqual({ kind: 'caller', projectId: 'proj-1', callerSessionId: 'session-a' });

    const mixed = [toolCall(1, 'proj-1/session-a'), toolCall(2, 'proj-1/session-b')];
    expect(takeArgumentCaller(mixed)).toEqual({ kind: 'refused', ids: [1, 2] });
  });
});

describe('caller-url helpers for one shared connection', () => {
  const sessionUrl = 'http://127.0.0.1:41234/mcp/proj-1/session-a';

  it('names the shared URL on the same server as the session URL', () => {
    expect(callerInArgumentsUrl(sessionUrl)).toBe('http://127.0.0.1:41234/mcp/caller-in-arguments');
    expect(callerInArgumentsUrl('not a url')).toBeUndefined();
  });

  it('takes the caller tail from a session URL, and nothing from a URL without a caller', () => {
    expect(callerOfSessionUrl(sessionUrl)).toBe('proj-1/session-a');
    expect(callerOfSessionUrl('http://127.0.0.1:41234/mcp/proj-1')).toBeUndefined();
    expect(callerOfSessionUrl(undefined)).toBeUndefined();
  });

  it('round-trips the tail through the argument parser', () => {
    expect(parseArgumentCaller(callerOfSessionUrl(sessionUrl))).toEqual({ projectId: 'proj-1', callerSessionId: 'session-a' });
  });
});
