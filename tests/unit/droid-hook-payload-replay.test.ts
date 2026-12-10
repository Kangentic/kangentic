/**
 * Droid's hook payloads, replayed through the real event bridge.
 *
 * `tests/fixtures/droid-hooks/droid-1.30.0-<scenario>.jsonl` hold what Droid
 * 1.30.0's TUI sent on Windows, one payload a line in the order it sent them
 * (ids and paths are stand-ins). Each payload goes to the command
 * `buildDroidHookSettings` registers for its event, run through the system
 * shell: cmd on Windows, which is the shell Droid runs a hook in there.
 *
 * What a user loses if a test here fails: a Command Terminal closes while its
 * Droid is still running, because the end of a subagent, or of the conversation
 * a `/clear` left, was read as the agent's own.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildDroidHookSettings } from '../../src/main/agent/adapters/droid/hook-manager';
import { EventType, type SessionEvent } from '../../src/shared/types';

const BRIDGE = path.resolve(__dirname, '../../src/main/agent/event-bridge.js');
const FIXTURES = path.resolve(__dirname, '../fixtures/droid-hooks');

interface DroidHookPayload {
  hook_event_name: string;
  session_id: string;
}

let workspace: string;
let eventsPath: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'droid-hook-replay-'));
  eventsPath = path.join(workspace, 'events.jsonl');
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

/** Every event the bridge wrote for a captured run, in order. */
function replay(scenario: string): SessionEvent[] {
  const { hooks } = buildDroidHookSettings(BRIDGE, eventsPath);
  const lines = fs.readFileSync(path.join(FIXTURES, `droid-1.30.0-${scenario}.jsonl`), 'utf-8').split('\n').filter(Boolean);
  expect(lines.length).toBeGreaterThan(0);
  for (const line of lines) {
    const payload = JSON.parse(line) as DroidHookPayload;
    // The first entry is the event bridge's; PreToolUse's second is the browser policy's.
    const command = hooks[payload.hook_event_name]?.[0].hooks[0].command;
    if (command) execSync(command, { input: line, timeout: 10_000, stdio: ['pipe', 'pipe', 'pipe'] });
  }
  // The bridge logs a malformed or unknown directive here instead of failing.
  expect(fs.existsSync(path.join(workspace, 'events-bridge.error.log'))).toBe(false);
  return fs.readFileSync(eventsPath, 'utf-8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as SessionEvent);
}

describe('a SessionEnd', () => {
  it.each(['quit', 'ctrl-c'])('is reported when the session itself ends: %s', (scenario) => {
    const events = replay(scenario);
    expect(events.filter((event) => event.type === EventType.SessionEnd)).toHaveLength(1);
    expect(events.at(-1)?.type).toBe(EventType.SessionEnd);
  });

  it('is reported once for a /clear, before the new conversation starts, and not again after it', () => {
    const ends = replay('clear').map((event) => event.type).filter((type) => type === EventType.SessionEnd || type === EventType.SessionStart);
    expect(ends).toEqual([EventType.SessionEnd, EventType.SessionStart]);
  });

  it.each(['background-subagent', 'subagent-inside-turn', 'subagent-killed'])('is not reported for a subagent: %s', (scenario) => {
    expect(replay(scenario).filter((event) => event.type === EventType.SessionEnd)).toEqual([]);
  });
});
