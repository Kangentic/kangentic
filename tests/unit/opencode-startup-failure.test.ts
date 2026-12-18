/**
 * OpenCode's startup-failure notice (`describeStartupFailure`).
 *
 * A spawn whose OpenCode version cannot be read is wired as OpenCode 2 and passes
 * `--standalone`. An OpenCode 1 does not take that flag: it prints its logo and
 * whole help, no error line, and exits 1. OpenCode runs under a shell that
 * outlives it, so the agent-absence sweep finds it gone, and the sweep's notice
 * comes only from this method. Without it the card goes quiet and nothing says
 * why the agent never started.
 *
 * The fixture is what `opencode --standalone` printed on OpenCode 1.18.31.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { OpenCodeAdapter } from '../../src/main/agent/adapters/opencode';
import { OPENCODE_1_STARTED_AS_2 } from '../../src/main/agent/adapters/opencode/startup-failure';

const openCode1Help = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'opencode-1.18.31-standalone-rejected.txt'), 'utf-8');

/** A shell's ring: the typed command, what the CLI printed, and the prompt that came back. */
function ringOf(typedCommand: string, printed: string): string {
  return `PS C:\\Users\\dev\\project> ${typedCommand}\r\n${printed.replace(/\n/g, '\r\n')}\r\nPS C:\\Users\\dev\\project> `;
}

/** The same text as a terminal `columns` wide would break it. */
function wrappedAt(columns: number, text: string): string {
  return text.split('\n').flatMap((line) => line.match(new RegExp(`.{1,${columns}}`, 'gu')) ?? ['']).join('\n');
}

describe('OpenCode describeStartupFailure', () => {
  const adapter = new OpenCodeAdapter();

  it('says an OpenCode 1 was started as OpenCode 2 when it answers --standalone with its help', () => {
    const ring = ringOf('opencode --standalone --prompt "fix the bug"', openCode1Help);
    expect(adapter.describeStartupFailure(ring, 1)).toBe(
      'This OpenCode is OpenCode 1, which does not take --standalone. Kangentic could not read its version, so it started it as OpenCode 2.',
    );
    expect(OPENCODE_1_STARTED_AS_2.length).toBeLessThanOrEqual(200);
  });

  it('still says it through color codes and an 80-column terminal\'s line breaks', () => {
    const colored = `\x1b[90m${wrappedAt(80, openCode1Help)}\x1b[0m`;
    expect(adapter.describeStartupFailure(ringOf('opencode --standalone', colored), 1)).toBe(OPENCODE_1_STARTED_AS_2);
  });

  it('still says it when a terminal line break splits --standalone in the echoed launch line', () => {
    // An 80-column terminal breaks the echo wherever the row fills, which can be inside the flag.
    const ring = ringOf('opencode --stand\r\nalone --prompt "fix the bug"', openCode1Help);
    expect(adapter.describeStartupFailure(ring, 1)).toBe(OPENCODE_1_STARTED_AS_2);
  });

  it('still says it when a color sequence sits inside --standalone in the echoed launch line', () => {
    // ConPTY can repaint a row with a color change in the middle of a token.
    const ring = ringOf('opencode --stand\x1b[90malone\x1b[0m --prompt "fix the bug"', openCode1Help);
    expect(adapter.describeStartupFailure(ring, 1)).toBe(OPENCODE_1_STARTED_AS_2);
  });

  it('names nothing when OpenCode 1 printed its help for a launch that passed no --standalone', () => {
    // OpenCode 1 prints the same help for any option it does not know, so the help alone is not the reason.
    const ring = ringOf('opencode --agent build --no-such-option', openCode1Help);
    expect(adapter.describeStartupFailure(ring, 1)).toBeNull();
  });

  it('names nothing for an OpenCode that took --standalone and ended another way', () => {
    expect(adapter.describeStartupFailure(ringOf('opencode --standalone', 'Error: Unexpected error'), 1)).toBeNull();
    expect(adapter.describeStartupFailure(ringOf('opencode --standalone --prompt "say what --agent does"', ''), 0)).toBeNull();
    expect(adapter.describeStartupFailure('', 1)).toBeNull();
  });

  it('names nothing when only one of the two help lines is there', () => {
    const withoutAgentOption = openCode1Help.split('\n').filter((line) => !line.includes('--agent')).join('\n');
    expect(adapter.describeStartupFailure(ringOf('opencode --standalone', withoutAgentOption), 1)).toBeNull();
  });
});
