/**
 * The pty host's own App Nap hold (`pty-host-core.ts` over
 * `platform/app-nap-holder.ts`). DESKTOP-43 showed the host's thread clamped
 * too, and no Mac is available to show that main's activity covers it, so the
 * host holds one of its own. It learns when an agent works from the
 * `setActivity` command main posts for every change, and from its own session
 * removals and PTY exits. These drive the real core over a fake PTY and a fake
 * activity: the hold follows the commands, a failure relays a fixed code, the
 * self-check answers main, and a core given no activity (the in-process
 * fallback) holds nothing.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as nodePty from 'node-pty';
import { PtyHostCore } from '../../src/main/pty/host/pty-host-core';
import type { PtyHostEvent, PtyHostSpawnParams } from '../../src/main/pty/host/protocol';
import type { AppNapActivity, AppNapActivityState, AppNapFailureReporter } from '../../src/main/platform/app-nap-activity';
import { APP_NAP_TAIL_MS } from '../../src/main/platform/app-nap-holder';

function createFakePty() {
  let exitListener: ((event: { exitCode: number; signal?: number }) => void) | null = null;
  const pty = {
    pid: 4242,
    cols: 120,
    rows: 30,
    onData: () => ({ dispose: () => {} }),
    onExit: (listener: (event: { exitCode: number; signal?: number }) => void) => {
      exitListener = listener;
      return { dispose: () => { exitListener = null; } };
    },
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
  } as unknown as nodePty.IPty;
  return { pty, exit: (exitCode: number) => exitListener?.({ exitCode }) };
}

function spawnParams(sessionId: string, ptyId: number): PtyHostSpawnParams {
  return {
    ptyId,
    sessionId,
    projectId: 'project-1',
    agentName: null,
    transient: false,
    file: 'bash',
    args: [],
    cwd: '/mock/project',
    env: {},
    cols: 120,
    rows: 30,
    carryoverFromSessionId: null,
    agentSessionIdKnown: false,
  };
}

interface FakeActivity extends AppNapActivity {
  begin: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
  selfCheck: ReturnType<typeof vi.fn>;
}

function fakeActivity(): FakeActivity {
  return {
    begin: vi.fn(),
    end: vi.fn(),
    state: () => 'none',
    prepare: async () => {},
    selfCheck: vi.fn(async () => ({ outcome: 'passed' as const, errorName: null })),
  };
}

function makeCore(options: { withActivity: boolean }) {
  const events: PtyHostEvent[] = [];
  const fakes = new Map<number, ReturnType<typeof createFakePty>>();
  const activity = fakeActivity();
  let reporter: AppNapFailureReporter | null = null;
  let onStateChange: ((state: AppNapActivityState) => void) | null = null;
  let nextPtyId = 0;
  const core = new PtyHostCore({
    emit: (event) => events.push(event),
    resolveAgent: () => undefined,
    transcriptSinkFor: () => null,
    coalesceMs: 0,
    spawnPty: (() => {
      const fake = createFakePty();
      fakes.set(++nextPtyId, fake);
      return fake.pty;
    }) as unknown as typeof nodePty.spawn,
    platform: 'linux',
    ...(options.withActivity
      ? {
          createAppNapActivity: (given: AppNapFailureReporter, givenStateChange: (state: AppNapActivityState) => void) => {
            reporter = given;
            onStateChange = givenStateChange;
            return activity;
          },
        }
      : {}),
  });
  return {
    core,
    events,
    activity,
    fakeFor: (ptyId: number) => fakes.get(ptyId),
    reporter: () => {
      if (!reporter) throw new Error('the core built no App Nap activity');
      return reporter;
    },
    tellState: (state: AppNapActivityState) => {
      if (!onStateChange) throw new Error('the core built no App Nap activity');
      onStateChange(state);
    },
  };
}

describe('the pty host core\'s App Nap hold', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('begins on the first thinking session main reports, and ends one tail after it goes idle', () => {
    const { core, activity } = makeCore({ withActivity: true });
    core.spawn(spawnParams('session-1', 1));
    core.handleCommand({ type: 'setActivity', sessionId: 'session-1', activity: 'thinking' });
    expect(activity.begin).toHaveBeenCalledTimes(1);

    core.handleCommand({ type: 'setActivity', sessionId: 'session-1', activity: 'idle' });
    vi.advanceTimersByTime(APP_NAP_TAIL_MS - 1);
    expect(activity.end).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(activity.end).toHaveBeenCalledTimes(1);
  });

  it('treats a session main removed as idle', () => {
    const { core, activity } = makeCore({ withActivity: true });
    core.spawn(spawnParams('session-1', 1));
    core.handleCommand({ type: 'setActivity', sessionId: 'session-1', activity: 'thinking' });
    core.handleCommand({ type: 'removeSession', sessionId: 'session-1' });
    vi.advanceTimersByTime(APP_NAP_TAIL_MS);
    expect(activity.end).toHaveBeenCalledTimes(1);
  });

  it('treats a session whose PTY exited as idle, since a crash mid-turn sends no idle', () => {
    const { core, activity, fakeFor } = makeCore({ withActivity: true });
    core.spawn(spawnParams('session-1', 1));
    core.handleCommand({ type: 'setActivity', sessionId: 'session-1', activity: 'thinking' });
    fakeFor(1)?.exit(1);
    vi.advanceTimersByTime(APP_NAP_TAIL_MS);
    expect(activity.end).toHaveBeenCalledTimes(1);
  });

  it('ignores a thinking that main reads out of a dead agent after its PTY exited, so the hold still ends one tail after the exit', () => {
    const { core, activity, fakeFor } = makeCore({ withActivity: true });
    core.spawn(spawnParams('session-1', 1));
    core.handleCommand({ type: 'setActivity', sessionId: 'session-1', activity: 'thinking' });
    fakeFor(1)?.exit(1);
    vi.advanceTimersByTime(APP_NAP_TAIL_MS - 1);

    core.handleCommand({ type: 'setActivity', sessionId: 'session-1', activity: 'thinking' });
    vi.advanceTimersByTime(1);

    expect(activity.begin).toHaveBeenCalledTimes(1);
    expect(activity.end).toHaveBeenCalledTimes(1);
  });

  it('keeps holding when a replaced PTY exits late, since the session\'s new PTY is still working', () => {
    // A respawn on the same session id replaces the live PTY, and the old one's
    // exit can land after it (a young agent's kill is parked for its grace).
    const { core, activity, fakeFor } = makeCore({ withActivity: true });
    core.spawn(spawnParams('session-1', 1));
    core.handleCommand({ type: 'setActivity', sessionId: 'session-1', activity: 'thinking' });
    core.spawn(spawnParams('session-1', 2));
    core.handleCommand({ type: 'setActivity', sessionId: 'session-1', activity: 'thinking' });
    fakeFor(1)?.exit(0);
    vi.advanceTimersByTime(APP_NAP_TAIL_MS * 2);
    expect(activity.end).not.toHaveBeenCalled();

    core.handleCommand({ type: 'setActivity', sessionId: 'session-1', activity: 'idle' });
    vi.advanceTimersByTime(APP_NAP_TAIL_MS);
    expect(activity.end).toHaveBeenCalledTimes(1);
  });

  it('ignores activity for a session it does not hold, which would otherwise hold the activity for good', () => {
    const { core, activity } = makeCore({ withActivity: true });
    core.handleCommand({ type: 'setActivity', sessionId: 'never-spawned', activity: 'thinking' });
    expect(activity.begin).not.toHaveBeenCalled();
  });

  it('holds for an agent on an SSH host the router tells it of, until that session ends', () => {
    const { core, activity } = makeCore({ withActivity: true });
    core.noteRemoteActivity('remote-1', 'thinking');
    expect(activity.begin).toHaveBeenCalledTimes(1);

    core.noteRemoteSessionEnded('remote-1');
    vi.advanceTimersByTime(APP_NAP_TAIL_MS);
    expect(activity.end).toHaveBeenCalledTimes(1);
  });

  it('relays a failure as its stage\'s fixed code, once', () => {
    const { events, reporter } = makeCore({ withActivity: true });
    reporter().report(new Error('dlopen failed'), { tags: { stage: 'load' } });
    reporter().report(new Error('dlopen failed again'), { tags: { stage: 'load' } });
    reporter().report(new Error('begin failed'), { tags: { stage: 'begin' } });
    const relayed = events.filter((event) => event.type === 'handledError').map((event) => (event as { code: string }).code);
    expect(relayed).toEqual(['app_nap_load', 'app_nap_begin']);
  });

  it('maps each failure stage to its own fixed code', () => {
    const { events, reporter } = makeCore({ withActivity: true });
    const expectedCodes = {
      load: 'app_nap_load',
      begin: 'app_nap_begin',
      end: 'app_nap_end',
      check: 'app_nap_check',
      holder: 'app_nap_holder',
    } as const;
    for (const stage of Object.keys(expectedCodes) as Array<keyof typeof expectedCodes>) {
      events.length = 0;
      reporter().report(new Error('failed'), { tags: { stage } });
      const relayed = events.filter((event) => event.type === 'handledError');
      expect(relayed, stage).toHaveLength(1);
      expect((relayed[0] as { code: string }).code, stage).toBe(expectedCodes[stage]);
    }
  });

  it('stops holding on shutdown: a pending tail never ends the activity and a later thinking never begins it again', () => {
    const { core, activity } = makeCore({ withActivity: true });
    core.spawn(spawnParams('session-1', 1));
    core.handleCommand({ type: 'setActivity', sessionId: 'session-1', activity: 'thinking' });
    core.handleCommand({ type: 'setActivity', sessionId: 'session-1', activity: 'idle' });
    expect(activity.begin).toHaveBeenCalledTimes(1);

    core.handleCommand({ type: 'shutdown' });
    vi.advanceTimersByTime(APP_NAP_TAIL_MS * 2);
    expect(activity.end).not.toHaveBeenCalled();

    core.handleCommand({ type: 'setActivity', sessionId: 'session-1', activity: 'thinking' });
    expect(activity.begin).toHaveBeenCalledTimes(1);
  });

  it('tells main each change of its own activity\'s state, for a stall report main cannot ask it for', () => {
    const { events, tellState } = makeCore({ withActivity: true });
    tellState('held');
    tellState('none');
    expect(events.filter((event) => event.type === 'appNapState')).toEqual([
      { type: 'appNapState', state: 'held' },
      { type: 'appNapState', state: 'none' },
    ]);
  });

  // The real activity tells its first state inside its constructor, which runs inside the core's
  // constructor. Red-green: build the activity before `emit` is usable, or drop the callback, and
  // main never hears the first state.
  it('emits the state an activity tells during construction, as the first event', () => {
    const events: PtyHostEvent[] = [];
    new PtyHostCore({
      emit: (event) => events.push(event),
      resolveAgent: () => undefined,
      transcriptSinkFor: () => null,
      coalesceMs: 0,
      spawnPty: (() => createFakePty().pty) as unknown as typeof nodePty.spawn,
      platform: 'linux',
      createAppNapActivity: (_reporter, onStateChange) => {
        onStateChange('none');
        return fakeActivity();
      },
    });
    expect(events[0]).toEqual({ type: 'appNapState', state: 'none' });
  });

  // pty-host-entry.ts cannot be imported in a unit test (it takes the process's parent port).
  it('has the host entry forward the state callback into the real activity', () => {
    const entrySource = fs.readFileSync(path.join(__dirname, '../../src/main/pty/host/pty-host-entry.ts'), 'utf8');
    expect(entrySource).toMatch(/createAppNapActivity:\s*\(reporter,\s*onStateChange\)\s*=>\s*createAppNapActivity\(\{[^}]*\bonStateChange\b[^}]*\}\)/);
  });

  it('answers main\'s self-check with its own activity\'s result', async () => {
    const { core, activity } = makeCore({ withActivity: true });
    await expect(core.handleRequest('appNapSelfCheck', {})).resolves.toEqual({ outcome: 'passed', errorName: null });
    expect(activity.selfCheck).toHaveBeenCalledTimes(1);
  });

  it('holds nothing and answers unsupported when it was given no activity, as the in-process core is', async () => {
    const { core } = makeCore({ withActivity: false });
    core.spawn(spawnParams('session-1', 1));
    expect(() => core.handleCommand({ type: 'setActivity', sessionId: 'session-1', activity: 'thinking' })).not.toThrow();
    await expect(core.handleRequest('appNapSelfCheck', {})).resolves.toEqual({ outcome: 'unsupported', errorName: null });
  });
});
