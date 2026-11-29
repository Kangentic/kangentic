/**
 * A session moved to another account is told the account as it starts, through Claude's
 * SessionStart hook (task #1248): the real hook command, run through the real event bridge, prints
 * the reply Claude adds to the model's context, and still records the session's start.
 *
 * What a user loses if this goes: an agent moved by Automatic order or Switch to keeps working
 * with no idea its old account's artifacts are out of reach, and remakes them by guesswork, as
 * task #1246's agent did. The stdin is the shape Claude 2.1.332 sent on a `--resume` (probed for
 * this task), with its paths replaced.
 *
 * Test tier: Unit (vitest). Bridge output goes to a directory under `os.tmpdir()`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildHooks } from '../../src/main/agent/adapters/claude';
import { accountMoveNotice } from '../../src/main/accounts/account-move-notice';

const BRIDGE = path.resolve(__dirname, '../../src/main/agent/event-bridge.js');
const NOTICE = accountMoveNotice('dev.second@example.com');

let tmpDir: string;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-session-start-context-'));
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/**
 * The SessionStart command's arguments after its events path: the event type and its directives.
 * Found by the events path, not by position, so a shell that quotes the bridge path moves nothing.
 * The fake paths hold no spaces.
 */
function sessionStartArgs(sessionStartContext?: string): string[] {
  const hooks = buildHooks('/fake/event-bridge.js', '/fake/events.jsonl', {}, sessionStartContext ? { sessionStartContext } : {});
  const entries = hooks.SessionStart;
  expect(entries).toHaveLength(1);
  const tokens = entries[0].hooks[0].command.split(' ');
  const eventsIndex = tokens.findIndex((token) => token.includes('events.jsonl'));
  expect(eventsIndex).toBeGreaterThan(0);
  return tokens.slice(eventsIndex + 1);
}

function runBridge(args: string[], eventsPath: string): string {
  const input = JSON.stringify({ session_id: 'conversation-1', transcript_path: '/fake/t.jsonl', cwd: '/fake', hook_event_name: 'SessionStart', source: 'resume' });
  return execFileSync(process.execPath, [BRIDGE, eventsPath, ...args], { input, encoding: 'utf8', timeout: 15_000 });
}

describe('Claude SessionStart context for a moved session', () => {
  it('prints the notice as SessionStart additionalContext, and still records the start', () => {
    const eventsPath = path.join(tmpDir, 'with-context.jsonl');
    const stdout = runBridge(sessionStartArgs(NOTICE), eventsPath);

    expect(JSON.parse(stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: NOTICE } });
    const events = fs.readFileSync(eventsPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { type: string });
    expect(events.map((event) => event.type)).toEqual(['session_start']);
  });

  it('prints nothing for a session that was not moved', () => {
    const eventsPath = path.join(tmpDir, 'without-context.jsonl');
    expect(runBridge(sessionStartArgs(), eventsPath)).toBe('');
    expect(fs.existsSync(eventsPath)).toBe(true);
  });
});

describe('Claude SessionStart context through the WSL or SSH transport', () => {
  it('adds the transport reply command as a second SessionStart entry beside the event one', () => {
    const hooks = buildHooks('/fake/event-bridge.js', '/fake/events.jsonl', {}, {
      eventCommand: (eventType: string) => `sh transport event ${eventType}`,
      sessionStartContextCommand: 'sh transport reply session-start-context SPEC',
    });
    expect(hooks.SessionStart.map((entry) => entry.hooks[0].command)).toEqual([
      'sh transport event session_start',
      'sh transport reply session-start-context SPEC',
    ]);
  });
});

describe('the notice text', () => {
  it('names the account, says what cannot be reached, and how to move back', () => {
    expect(NOTICE).toContain('dev.second@example.com');
    expect(NOTICE).toContain('cannot be reached');
    expect(NOTICE).toContain('kangentic_switch_account');
  });

  it('says another account when the account has no name', () => {
    expect(accountMoveNotice(null)).toContain('another agent account');
  });
});
