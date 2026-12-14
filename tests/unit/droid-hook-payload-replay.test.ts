/**
 * Droid's hook payloads, replayed through the real event bridge and the real
 * activity engine.
 *
 * `tests/fixtures/droid-hooks/droid-1.30.0-<scenario>.jsonl` hold what Droid
 * 1.30.0's TUI sent on Windows, one payload a line in the order it sent them
 * (ids and paths are stand-ins). Each payload goes to the command
 * `buildDroidHookSettings` registers for its event, run through the system
 * shell: cmd on Windows, which is the shell Droid runs a hook in there.
 *
 * What a user loses if a test here fails: a column's On agent turn end runs
 * while the agent still works, or never, or a Command Terminal closes while
 * its Droid is still running.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildDroidHookSettings } from '../../src/main/agent/adapters/droid/hook-manager';
import { ActivityEngine } from '../../src/main/activity-engine/engine';
import { EventType, type SessionEvent } from '../../src/shared/types';

const BRIDGE = path.resolve(__dirname, '../../src/main/agent/event-bridge.js');
const FIXTURES = path.resolve(__dirname, '../fixtures/droid-hooks');
const SESSION_ID = 'droid-session';

interface DroidHookPayload {
  hook_event_name: string;
  session_id: string;
}

/** One hook Droid ran, and the events its command wrote. */
interface ReplayedHook {
  payload: DroidHookPayload;
  events: SessionEvent[];
}

let workspace: string;
const replays = new Map<string, ReplayedHook[]>();

beforeAll(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'droid-hook-replay-'));
});

afterAll(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

/** Runs a captured scenario through the hook commands, once. */
function replay(scenario: string): ReplayedHook[] {
  const known = replays.get(scenario);
  if (known) return known;
  const eventsPath = path.join(workspace, scenario, 'events.jsonl');
  fs.mkdirSync(path.dirname(eventsPath));
  const { hooks } = buildDroidHookSettings(BRIDGE, eventsPath);
  const lines = fs.readFileSync(path.join(FIXTURES, `droid-1.30.0-${scenario}.jsonl`), 'utf-8').split('\n').filter(Boolean);
  expect(lines.length).toBeGreaterThan(0);
  const replayed: ReplayedHook[] = [];
  let written = 0;
  for (const line of lines) {
    const payload = JSON.parse(line) as DroidHookPayload;
    // The first entry is the event bridge's; PreToolUse's second is the browser policy's.
    const command = hooks[payload.hook_event_name]?.[0].hooks[0].command;
    if (command) execSync(command, { input: line, timeout: 10_000, stdio: ['pipe', 'pipe', 'pipe'] });
    const events = fs.existsSync(eventsPath)
      ? fs.readFileSync(eventsPath, 'utf-8').split('\n').filter(Boolean).map((event) => JSON.parse(event) as SessionEvent)
      : [];
    replayed.push({ payload, events: events.slice(written) });
    written = events.length;
  }
  // The bridge logs a malformed or unknown directive here instead of failing.
  expect(fs.existsSync(path.join(path.dirname(eventsPath), 'events-bridge.error.log'))).toBe(false);
  replays.set(scenario, replayed);
  return replayed;
}

function eventsOf(scenario: string): SessionEvent[] {
  return replay(scenario).flatMap((hook) => hook.events);
}

/** Feeds a scenario to the engine. Returns the hooks, by index and name, that ended a turn, and the activity after each. */
function runEngine(scenario: string): { turnEnds: string[]; activities: string[] } {
  let currentHook = '';
  const turnEnds: string[] = [];
  const activities: string[] = [];
  const engine = new ActivityEngine(
    { onActivityChange() {}, onTurnStarted() {}, onTurnEnded() { turnEnds.push(currentHook); } },
    { idleStabilityWindowMs: 0, bgShellEscapeHatchMs: 300_000, staleThinkingTimeoutMs: 180_000 },
  );
  engine.initSession(SESSION_ID, false);
  for (const [index, hook] of replay(scenario).entries()) {
    currentHook = `${index} ${hook.payload.hook_event_name}`;
    for (const event of hook.events) engine.processEvent(SESSION_ID, event);
    activities.push(engine.getState(SESSION_ID)?.activity ?? 'none');
  }
  engine.dispose();
  return { turnEnds, activities };
}

/** Where in a scenario its last Stop is. */
function lastStop(scenario: string): string {
  const hooks = replay(scenario);
  const index = hooks.findLastIndex((hook) => hook.payload.hook_event_name === 'Stop');
  return `${index} Stop`;
}

describe('a turn end', () => {
  it.each([
    ['a turn of text alone', 'text-turn'],
    ['a turn with a tool call', 'tool-turn'],
    ['a turn that asked the user a question', 'question'],
    ['a subagent that ended inside the turn', 'subagent-inside-turn'],
    ['a background subagent, at the wake turn\'s Stop and not the first', 'background-subagent'],
    ['a background subagent the user killed', 'subagent-killed'],
    ['a subagent Droid read back after it finished', 'subagent-resumed'],
  ])('is reported once for %s', (_label, scenario) => {
    const { turnEnds, activities } = runEngine(scenario);
    expect(turnEnds).toEqual([lastStop(scenario)]);
    expect(activities.at(-1)).toBe('idle');
  });

  it('is reported at the first Stop of a turn the user\'s own Stop hook blocked, since nothing in it says so', () => {
    expect(runEngine('blocked-stop').turnEnds).toEqual(['1 Stop']);
  });

  it('is not reported for a permission prompt the user rejected with Esc, which is no finished work', () => {
    const { turnEnds, activities } = runEngine('permission-esc');
    expect(turnEnds).toEqual([]);
    expect(activities.at(-1)).toBe('idle');
  });

  it('waits for the answer to an open question', () => {
    const { activities } = runEngine('question');
    const wait = replay('question').findIndex((hook) => hook.payload.hook_event_name === 'Notification');
    expect(activities[wait]).toBe('permission');
    expect(activities[wait + 1]).toBe('thinking');
  });
});

describe('a SessionEnd', () => {
  it.each(['quit', 'ctrl-c'])('is reported when the session itself ends: %s', (scenario) => {
    const events = eventsOf(scenario);
    expect(events.filter((event) => event.type === EventType.SessionEnd)).toHaveLength(1);
    expect(events.at(-1)?.type).toBe(EventType.SessionEnd);
  });

  it('is reported once for a /clear, before the new conversation starts, and not again after it', () => {
    const ends = eventsOf('clear').map((event) => event.type).filter((type) => type === EventType.SessionEnd || type === EventType.SessionStart);
    expect(ends).toEqual([EventType.SessionEnd, EventType.SessionStart]);
  });

  it.each(['background-subagent', 'subagent-inside-turn', 'subagent-killed'])('is not reported for a subagent: %s', (scenario) => {
    expect(eventsOf(scenario).filter((event) => event.type === EventType.SessionEnd)).toEqual([]);
  });
});

describe('a subagent', () => {
  it.each(['background-subagent', 'subagent-inside-turn', 'subagent-killed'])('starts and stops under its own id: %s', (scenario) => {
    const starts = eventsOf(scenario).filter((event) => event.type === EventType.SubagentStart);
    expect(starts).toHaveLength(1);
    expect(starts[0].subagentId).not.toBe(replay(scenario)[0].payload.session_id);
    expect(eventsOf(scenario).find((event) => event.type === EventType.SubagentStop)?.subagentId).toBe(starts[0].subagentId);
  });

  it.each(['text-turn', 'tool-turn', 'clear', 'quit'])('is never the session\'s own start: %s', (scenario) => {
    expect(eventsOf(scenario).filter((event) => event.type === EventType.SubagentStart)).toEqual([]);
  });
});
