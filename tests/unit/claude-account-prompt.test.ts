/**
 * Claude's account prompt on the screen (`promptHoldingKeys`). A resume on another account
 * opens it after SessionStart, no hook reports it, and its focus is on "Exit Claude Code",
 * so a column message typed into it ends the agent. A miss here loses the agent; a false
 * match holds every message to a working one.
 *
 * Each case goes through the real headless terminal and its serializer, which is what
 * `SessionManager.automatedKeysScreenBlocker` reads. The wording is from Claude Code 2.1.345.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { ClaudeAdapter } from '../../src/main/agent/adapters/claude/claude-adapter';
import { HeadlessFrameBuffer } from '../../src/main/pty/buffer/headless-frame';

const HELD = 'the agent is asking which account to use';

const PROMPT_ROWS = [
  'This session belongs to another account',
  '',
  'Started as    dev@example.com',
  'Logged in as  dev@example.org',
  '',
  '❯ Exit Claude Code',
  '  Change login',
  '  Copy to dev@example.org and continue',
  '  Continue, and don\'t ask again for dev@example.com → dev@example.org',
  '',
  'enter to confirm · esc to exit',
];

const INPUT_BOX_ROWS = ['────────────', '❯ ', '────────────', '  Opus · 12% context'];

const buffers: HeadlessFrameBuffer[] = [];

afterEach(() => {
  for (const buffer of buffers.splice(0)) buffer.dispose();
});

const ENTER_ALT_SCREEN = '\x1b[?1049h';
const CLEAR = '\x1b[2J\x1b[H';

/** What the adapter answers for a terminal that received `output`. */
async function heldBy(output: string, cols = 120): Promise<string | null> {
  const buffer = new HeadlessFrameBuffer(cols, 40);
  buffers.push(buffer);
  buffer.write(output);
  return new ClaudeAdapter().promptHoldingKeys(await buffer.serialize(0));
}

const rows = (lines: readonly string[]): string => lines.join('\r\n');

describe('Claude\'s account prompt', () => {
  it.each([
    ['the alternate screen', ENTER_ALT_SCREEN],
    ['the normal screen', ''],
  ])('holds keys while it shows on %s, under the restored conversation', async (_label, screen) => {
    expect(await heldBy(`${screen}${CLEAR}${rows(['● Still in Design.', '', ...PROMPT_ROWS])}`)).toBe(HELD);
  });

  it('holds keys in a terminal too narrow for its rows', async () => {
    expect(await heldBy(`${ENTER_ALT_SCREEN}${CLEAR}${rows(PROMPT_ROWS)}`, 24)).toBe(HELD);
  });

  // Claude's other screens draw this footer as "Enter to confirm · Esc to ...".
  it('holds keys whatever case the footer is drawn in', async () => {
    const capitalized = [...PROMPT_ROWS.slice(0, -1), 'Enter to confirm · Esc to exit'];
    expect(await heldBy(`${ENTER_ALT_SCREEN}${CLEAR}${rows(capitalized)}`)).toBe(HELD);
  });

  it('holds keys when each word is placed by a cursor move', async () => {
    const moved = rows(PROMPT_ROWS).replaceAll(' ', '\x1b[1C');
    expect(await heldBy(`${ENTER_ALT_SCREEN}${CLEAR}${moved}`)).toBe(HELD);
  });

  it.each([
    ['the alternate screen', ENTER_ALT_SCREEN],
    ['the normal screen', ''],
  ])('lets keys in once it is answered on %s', async (_label, screen) => {
    const answered = `${CLEAR}${rows(['● Still in Design.', '', ...INPUT_BOX_ROWS])}`;
    expect(await heldBy(`${screen}${CLEAR}${rows(PROMPT_ROWS)}${answered}`)).toBeNull();
  });

  it('lets keys in when a conversation quotes it', async () => {
    expect(await heldBy(`${ENTER_ALT_SCREEN}${CLEAR}${rows([...PROMPT_ROWS, '', ...INPUT_BOX_ROWS])}`)).toBeNull();
  });

  it('lets keys in on an empty screen', async () => {
    expect(await heldBy('')).toBeNull();
  });
});
