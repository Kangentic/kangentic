/**
 * The retrieval worker's own App Nap hold (`retrieval/worker/worker-app-nap.ts`).
 * On 0.66.0 main and the pty host each held an activity and the worker held
 * none, and the worker was the process that went unscheduled on a backgrounded
 * Mac (Sentry DESKTOP-63). Main's holder already decides when to hold and keeps
 * its tail, so the worker follows main's begins and ends (`appNapHeld`, and the
 * value in `init`), and tells main each change of its state for its crash
 * report. These drive the module over a fake activity, as
 * `pty-host-core-app-nap.test.ts` drives the host's.
 */
import { describe, expect, it, vi } from 'vitest';
import type { AppNapActivity, AppNapActivityState, AppNapFailureReporter } from '../../src/main/platform/app-nap-activity';
import { createWorkerAppNap, type WorkerAppNapPost } from '../../src/main/retrieval/worker/worker-app-nap';
import { mirrorAppNapHold } from '../../src/main/platform/app-nap-main';

interface FakeActivity extends AppNapActivity {
  begin: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
  selfCheck: ReturnType<typeof vi.fn>;
}

function makeWorkerAppNap() {
  const posted: Array<Parameters<WorkerAppNapPost>[0]> = [];
  let reporter: AppNapFailureReporter | null = null;
  let tellState: ((state: AppNapActivityState) => void) | null = null;
  let held = false;
  const activity: FakeActivity = {
    begin: vi.fn(() => {
      held = true;
      tellState?.('held');
    }),
    end: vi.fn(() => {
      held = false;
      tellState?.('none');
    }),
    state: () => (held ? 'held' : 'none'),
    prepare: async () => {},
    selfCheck: vi.fn(async () => ({ outcome: 'passed' as const, errorName: null })),
  };
  const workerAppNap = createWorkerAppNap({
    createActivity: (givenReporter, onStateChange) => {
      reporter = givenReporter;
      tellState = onStateChange;
      onStateChange('none');
      return activity;
    },
    post: (message) => posted.push(message),
  });
  return {
    workerAppNap,
    activity,
    posted,
    reporter: () => {
      if (!reporter) throw new Error('the worker built no App Nap activity');
      return reporter;
    },
  };
}

describe('the retrieval worker\'s App Nap hold', () => {
  it('begins when main says it holds one, and ends when main lets go', () => {
    const { workerAppNap, activity } = makeWorkerAppNap();
    workerAppNap.applyHeld(true);
    expect(activity.begin).toHaveBeenCalledTimes(1);
    expect(activity.end).not.toHaveBeenCalled();
    workerAppNap.applyHeld(false);
    expect(activity.end).toHaveBeenCalledTimes(1);
  });

  it('tells main each state, from the first, so a crash report says whether it held one', () => {
    const { workerAppNap, posted } = makeWorkerAppNap();
    workerAppNap.applyHeld(true);
    workerAppNap.applyHeld(false);
    expect(posted.filter((message) => message.type === 'appNapState')).toEqual([
      { type: 'appNapState', state: 'none' },
      { type: 'appNapState', state: 'held' },
      { type: 'appNapState', state: 'none' },
    ]);
  });

  it('relays each failure stage as its own fixed code, once, with the error\'s class and never its message', () => {
    const { posted, reporter } = makeWorkerAppNap();
    const expectedCodes = { load: 'app_nap_load', begin: 'app_nap_begin', end: 'app_nap_end', check: 'app_nap_check' } as const;
    for (const stage of Object.keys(expectedCodes) as Array<keyof typeof expectedCodes>) {
      reporter().report(new TypeError('/private/path/that/must/not/leak'), { tags: { stage } });
      reporter().report(new TypeError('again'), { tags: { stage } });
    }
    const relayed = posted.filter((message) => message.type === 'handledError');
    expect(relayed).toEqual(Object.values(expectedCodes).map((code) => ({ type: 'handledError', code, errorName: 'TypeError' })));
    expect(JSON.stringify(relayed)).not.toContain('private');
  });

  it('answers main\'s self-check with its own activity\'s result', async () => {
    const { workerAppNap, activity } = makeWorkerAppNap();
    await expect(workerAppNap.selfCheck()).resolves.toEqual({ outcome: 'passed', errorName: null });
    expect(activity.selfCheck).toHaveBeenCalledTimes(1);
  });
});

describe('main\'s hold mirrored to the retrieval worker (mirrorAppNapHold)', () => {
  it('tells the worker after main\'s own begin and end, so the worker holds on main\'s edges', () => {
    const calls: string[] = [];
    const mainActivity = { begin: () => calls.push('main.begin'), end: () => calls.push('main.end') };
    const mirrored = mirrorAppNapHold(mainActivity, (held) => calls.push(`worker.${held ? 'held' : 'released'}`));
    mirrored.begin();
    mirrored.end();
    expect(calls).toEqual(['main.begin', 'worker.held', 'main.end', 'worker.released']);
  });

  it('keeps main\'s own call when telling the worker throws', () => {
    const mainActivity = { begin: vi.fn(), end: vi.fn() };
    const mirrored = mirrorAppNapHold(mainActivity, () => {
      throw new Error('the worker is gone');
    });
    expect(() => mirrored.begin()).not.toThrow();
    expect(mainActivity.begin).toHaveBeenCalledTimes(1);
  });
});
