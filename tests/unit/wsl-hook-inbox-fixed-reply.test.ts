/**
 * `fixedReplyOf` answers a fixed-reply hook (the account notice's `session-start-context`) from its
 * encoded spec. A spec it cannot use must answer an empty reply, which prints nothing, rather than
 * throw or print junk into the agent's context. Test tier: Unit (vitest).
 */
import { describe, it, expect } from 'vitest';
import { fixedReplyOf } from '../../src/main/pty/readers/wsl-hook-inbox';

function encode(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

describe('fixedReplyOf', () => {
  it('returns the JSON of an object reply', () => {
    const reply = { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'hello' } };
    expect(fixedReplyOf(encode(JSON.stringify({ reply })))).toBe(JSON.stringify(reply));
  });

  it.each([
    ['malformed base64 and JSON', '!!!not base64 or json!!!'],
    ['valid base64 of invalid JSON', encode('{not json')],
    ['an empty object', encode('{}')],
    ['a string reply', encode(JSON.stringify({ reply: 'text' }))],
    ['a null reply', encode(JSON.stringify({ reply: null }))],
    ['a null spec', encode('null')],
    ['a non-object spec', encode('42')],
  ])('returns an empty reply for %s', (_label, encodedSpec) => {
    expect(fixedReplyOf(encodedSpec)).toBe('');
  });
});
