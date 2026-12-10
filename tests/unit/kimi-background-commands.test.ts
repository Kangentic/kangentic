/**
 * Kimi Code's background commands, over wire records captured from a real 2.9.1
 * TUI (`tests/fixtures/kimi-background/`, run against a local stand-in for the
 * model API; the prompts and the working directory are replaced).
 *
 * What a user loses if it breaks: a Kimi task reads idle while its build runs,
 * so the column's On agent turn end automations run early, or it reads working
 * for as long as a dev server lives, so they never run.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActivityEngine } from '../../src/main/activity-engine/engine';
import { KimiSessionHistoryParser } from '../../src/main/agent/adapters/kimi/session-history-parser';
import { EventType } from '../../src/shared/types';

const FIXTURES = path.resolve(__dirname, '../fixtures/kimi-background');
const SESSION_ID = 'kimi-session';

function wire(name: string): string[] {
  return fs.readFileSync(path.join(FIXTURES, `kimi-2.9.1-wire-${name}.jsonl`), 'utf-8').trim().split('\n');
}

function backgroundEvents(name: string, reportsBackgroundCommands = true) {
  const parseChunk = KimiSessionHistoryParser.createParse({ reportsBackgroundCommands });
  return wire(name)
    .flatMap((line) => parseChunk(line + '\n', 'append').events)
    .filter((event) => event.type === EventType.BackgroundShellStart || event.type === EventType.BackgroundShellEnd);
}

describe('the events each kind of background command writes', () => {
  it.each([
    ['launch', 'bash-a1tvt3bu'],
    // A foreground command that ran past its timeout, which Kimi moves to the background.
    ['timeout', 'bash-tp95mxgu'],
    // Ended by the agent's own TaskStop.
    ['stopped', 'bash-lxhpmlji'],
  ])('%s: a start and an end by task id, with no tool id on the start', (name, taskId) => {
    const events = backgroundEvents(name);
    expect(events.map((event) => [event.type, event.detail])).toEqual([
      [EventType.BackgroundShellStart, taskId],
      [EventType.BackgroundShellEnd, taskId],
    ]);
    // The tool.result after it closes the call. A start that closed it too would count it twice.
    expect(events[0]).not.toHaveProperty('toolId');
    expect(events[0]).not.toHaveProperty('noActivityHold');
  });

  it('flagged: a start that holds nothing', () => {
    expect(backgroundEvents('flagged')[0]).toMatchObject({ type: EventType.BackgroundShellStart, detail: 'bash-55sdzjx2', noActivityHold: true });
  });

  it('foreground: nothing', () => {
    expect(backgroundEvents('foreground')).toEqual([]);
  });

  // A session that is not offered the mark tool could never release a server's hold.
  it.each(['launch', 'timeout', 'stopped', 'flagged'])('%s: nothing for a session that does not report background commands', (name) => {
    expect(backgroundEvents(name, false)).toEqual([]);
  });
});

describe('the hold, replayed through the engine', () => {
  let engine: ActivityEngine;
  let parseChunk: ReturnType<typeof KimiSessionHistoryParser.createParse>;

  beforeEach(() => {
    vi.useFakeTimers();
    engine = new ActivityEngine(
      { onActivityChange: () => {}, onSyntheticEvent: () => {} },
      { bgShellEscapeHatchMs: 600_000, bgShellOnlyGraceMs: 600_000, staleThinkingTimeoutMs: 600_000, idleStabilityWindowMs: 0 },
    );
    engine.initSession(SESSION_ID);
    parseChunk = KimiSessionHistoryParser.createParse({ reportsBackgroundCommands: true });
  });

  afterEach(() => {
    engine.dispose();
    vi.useRealTimers();
  });

  /** Feed a run's records up to and including the first of `lastType`, and return the ones left. */
  function feedThrough(lines: string[], lastType: string): string[] {
    const end = lines.findIndex((line) => JSON.parse(line).type === lastType) + 1;
    expect(end, `no ${lastType} in the capture`).toBeGreaterThan(0);
    for (const line of lines.slice(0, end)) {
      for (const event of parseChunk(line + '\n', 'append').events) engine.processEvent(SESSION_ID, event);
    }
    vi.advanceTimersByTime(10);
    return lines.slice(end);
  }

  it.each(['launch', 'timeout'])('%s: the task is working after the turn ends, until the command exits', (name) => {
    const afterTurn = feedThrough(wire(name), 'turn.ended');
    expect(engine.getState(SESSION_ID)?.activity).toBe('thinking');
    expect(engine.getState(SESSION_ID)?.pendingToolCount).toBe(0);

    feedThrough(afterTurn, 'task.terminated');
    expect(engine.getState(SESSION_ID)?.activity).toBe('idle');
  });

  it('flagged: the task is idle at the turn\'s end, while the command still runs', () => {
    feedThrough(wire('flagged'), 'turn.ended');
    expect(engine.getState(SESSION_ID)?.activity).toBe('idle');
  });

  it('launch: the turn Kimi opens to report the exit ends idle, with nothing held', () => {
    const afterTurn = feedThrough(wire('launch'), 'turn.ended');
    expect(feedThrough(afterTurn, 'turn.ended')).toEqual([]);
    expect(engine.getState(SESSION_ID)?.activity).toBe('idle');
    expect(engine.getState(SESSION_ID)?.activeBackgroundShellIds.size).toBe(0);
  });
});
