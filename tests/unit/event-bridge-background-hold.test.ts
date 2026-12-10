/**
 * The bridge's guards on `appendBackgroundHold` and `dropWhenFieldsDiffer`.
 *
 * The directive builders refuse a bad payload, so the branches that skip a
 * stale or hand-written hook command are reached only by a forged directive.
 * The happy paths (a real agy Stop that holds, closes, or belongs to a
 * subagent) run through the real payloads in antigravity-hooks-and-trust.test.ts.
 * Runs the real `transformHookEvent` the bridge process and main's WSL inbox use.
 */
import { describe, it, expect } from 'vitest';
import { transformHookEvent } from '../../src/main/agent/event-bridge';

function forgedDirective(kind: string, payload: unknown): string {
  return `${kind}:${Buffer.from(JSON.stringify(payload)).toString('base64')}`;
}

function run(directives: string[], payload: unknown, rawInput?: string): { lines: Array<Record<string, unknown>>; errors: string[] } {
  const errors: string[] = [];
  const lines = transformHookEvent({
    eventType: 'idle',
    directives,
    input: rawInput ?? JSON.stringify(payload),
    now: 1,
    logError: (message: string) => errors.push(message),
  }).map((line: string) => JSON.parse(line) as Record<string, unknown>);
  return { lines, errors };
}

describe('appendBackgroundHold guards', () => {
  const hold = (overrides: Record<string, unknown> = {}): string =>
    forgedDirective('appendBackgroundHold', { path: ['fullyIdle'], holdId: 'background-work', expiresAfterMs: 1000, ...overrides });

  it('writes only the turn end when the flag is missing or not a boolean', () => {
    for (const payload of [{}, { fullyIdle: 'false' }, { fullyIdle: null }, { fullyIdle: 0 }]) {
      expect(run([hold()], payload).lines, JSON.stringify(payload)).toEqual([expect.objectContaining({ type: 'idle' })]);
    }
  });

  it('writes only the turn end, and reports nothing, when the payload is not JSON', () => {
    const { lines, errors } = run([hold()], null, 'not json');
    expect(lines).toEqual([expect.objectContaining({ type: 'idle' })]);
    expect(errors).toEqual([]);
  });

  it('rejects a hold id that is not a shell id, and says so', () => {
    const { lines, errors } = run([hold({ holdId: 'has a space; rm' })], { fullyIdle: false });
    expect(lines).toEqual([expect.objectContaining({ type: 'idle' })]);
    expect(errors.join('\n')).toContain('invalid appendBackgroundHold payload');
  });

  it('opens the hold with no expiry when the forged expiresAfterMs is not a positive number', () => {
    for (const expiresAfterMs of [0, -5, 'soon']) {
      const [start] = run([hold({ expiresAfterMs })], { fullyIdle: false }).lines;
      expect(start, String(expiresAfterMs)).toEqual({ ts: 1, type: 'background_shell_start', detail: 'background-work' });
    }
  });
});

describe('dropWhenFieldsDiffer guards', () => {
  const drop = (): string => forgedDirective('dropWhenFieldsDiffer', { field: 'conversationId', otherField: 'rootConversationId' });
  const hold = forgedDirective('appendBackgroundHold', { path: ['fullyIdle'], holdId: 'background-work', expiresAfterMs: 1000 });

  it('drops the event and the appended hold when the two ids differ', () => {
    expect(run([hold, drop()], { conversationId: 'child', rootConversationId: 'root', fullyIdle: false }).lines).toEqual([]);
  });

  it('keeps the event when the ids match', () => {
    const { lines } = run([hold, drop()], { conversationId: 'same', rootConversationId: 'same', fullyIdle: false });
    expect(lines.map((line) => line.type)).toEqual(['background_shell_start', 'idle']);
  });

  it('keeps the event when either field is missing or not a string', () => {
    for (const payload of [{ conversationId: 'a' }, { rootConversationId: 'b' }, { conversationId: 1, rootConversationId: 2 }, { conversationId: 'a', rootConversationId: null }]) {
      expect(run([drop()], payload).lines, JSON.stringify(payload)).toEqual([expect.objectContaining({ type: 'idle' })]);
    }
  });

  it('keeps the event when the payload is not JSON, or the directive names no field', () => {
    expect(run([drop()], null, 'not json').lines).toEqual([expect.objectContaining({ type: 'idle' })]);
    const nameless = forgedDirective('dropWhenFieldsDiffer', { field: 'conversationId' });
    expect(run([nameless], { conversationId: 'a', rootConversationId: 'b' }).lines).toEqual([expect.objectContaining({ type: 'idle' })]);
  });
});
