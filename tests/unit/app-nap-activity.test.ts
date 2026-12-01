/**
 * The macOS App Nap activity (`src/main/platform/app-nap-activity.ts`), driven
 * over a fake koffi that plays the Objective-C runtime. No Mac runs this tier,
 * so this is what pins the native contract: the exact non-variadic
 * `objc_msgSend` prototypes arm64 needs, the options value that leaves idle
 * sleep alone, a retained token released at the end, a load failure reported
 * once, and no koffi import off macOS.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { PROGRAM, parseProgramOutput, sourceOptionsValue } from '../../scripts/check-ns-activity-options.mjs';
import {
  APP_NAP_ACTIVITY_REASON,
  FOUNDATION_PATH,
  LIBOBJC_PATH,
  NS_ACTIVITY_USER_INITIATED_ALLOWING_IDLE_SYSTEM_SLEEP,
  OBJC_PROTOTYPES,
  createAppNapActivity,
  type AppNapKoffi,
} from '../../src/main/platform/app-nap-activity';

interface FakeObject { kind: string; id: number }

interface FakeRuntime {
  koffi: AppNapKoffi;
  loads: string[];
  prototypes: string[];
  calls: string[];
  beginOptions: unknown[];
}

/** A fake libobjc. Every message is logged as `<receiver kind>.<selector>`. */
function fakeRuntime(overrides: { missingClass?: string; failOn?: 'begin' | 'end'; failure?: unknown } = {}): FakeRuntime {
  const loads: string[] = [];
  const prototypes: string[] = [];
  const calls: string[] = [];
  const beginOptions: unknown[] = [];
  let nextId = 0;
  const make = (kind: string): FakeObject => ({ kind, id: ++nextId });
  const selectorName = (selector: unknown): string => (selector as { selector: string }).selector;
  const kindOf = (receiver: unknown): string => (receiver as FakeObject).kind;
  const implementations: Record<string, (...args: unknown[]) => unknown> = {
    [OBJC_PROTOTYPES.getClass]: (name) => (name === overrides.missingClass ? null : make(`class:${String(name)}`)),
    [OBJC_PROTOTYPES.registerSelector]: (name) => ({ selector: String(name) }),
    [OBJC_PROTOTYPES.poolPush]: () => {
      calls.push('pool.push');
      return make('pool');
    },
    [OBJC_PROTOTYPES.poolPop]: () => {
      calls.push('pool.pop');
    },
    [OBJC_PROTOTYPES.sendObject]: (receiver, selector) => {
      const name = selectorName(selector);
      calls.push(`${kindOf(receiver)}.${name}`);
      if (name === 'processInfo') return make('processInfo');
      if (name === 'alloc') return make('string');
      if (name === 'retain') return receiver;
      throw new Error(`unexpected selector ${name}`);
    },
    [OBJC_PROTOTYPES.sendString]: (receiver, selector, text) => {
      calls.push(`${kindOf(receiver)}.${selectorName(selector)}(${String(text)})`);
      return receiver;
    },
    [OBJC_PROTOTYPES.sendBegin]: (receiver, selector, options) => {
      calls.push(`${kindOf(receiver)}.${selectorName(selector)}`);
      beginOptions.push(options);
      if (overrides.failOn === 'begin') throw overrides.failure;
      return make('token');
    },
    [OBJC_PROTOTYPES.sendVoid]: (receiver, selector, argument) => {
      const suffix = argument ? `(${kindOf(argument)})` : '';
      calls.push(`${kindOf(receiver)}.${selectorName(selector)}${suffix}`);
      if (overrides.failOn === 'end' && selectorName(selector) === 'endActivity:') throw overrides.failure;
    },
  };
  const koffi: AppNapKoffi = {
    load(libraryPath) {
      loads.push(libraryPath);
      return {
        func(definition) {
          prototypes.push(definition);
          const implementation = implementations[definition];
          if (!implementation) throw new Error(`no fake for ${definition}`);
          return implementation;
        },
      };
    },
  };
  return { koffi, loads, prototypes, calls, beginOptions };
}

function fakeReporter(): { report: ReturnType<typeof vi.fn> } {
  return { report: vi.fn(() => true) };
}

function darwinActivity(runtime: FakeRuntime, reporter = fakeReporter()) {
  const loadKoffi = vi.fn(async () => runtime.koffi);
  const activity = createAppNapActivity({ platform: 'darwin', loadKoffi, reporter });
  return { activity, loadKoffi, reporter };
}

describe('the App Nap activity on macOS', () => {
  it('binds libobjc after Foundation is loaded, with one exact objc_msgSend prototype per call shape', async () => {
    const runtime = fakeRuntime();
    const { activity } = darwinActivity(runtime);
    await activity.prepare();
    expect(runtime.loads).toEqual([LIBOBJC_PATH, FOUNDATION_PATH]);
    const sends = runtime.prototypes.filter((definition) => definition.includes('objc_msgSend'));
    expect(sends).toEqual([
      'void *objc_msgSend(void *receiver, void *selector)',
      'void *objc_msgSend(void *receiver, void *selector, const char *text)',
      'void *objc_msgSend(void *receiver, void *selector, uint64_t options, void *reason)',
      'void objc_msgSend(void *receiver, void *selector, void *argument)',
    ]);
    // A variadic prototype would pass arguments wrongly on arm64.
    for (const definition of runtime.prototypes) expect(definition).not.toContain('...');
  });

  it('begins a user-initiated activity that still allows idle sleep, and retains its token inside a pool', async () => {
    const runtime = fakeRuntime();
    const { activity } = darwinActivity(runtime);
    await activity.prepare();
    activity.begin();
    expect(activity.state()).toBe('held');
    expect(NS_ACTIVITY_USER_INITIATED_ALLOWING_IDLE_SYSTEM_SLEEP).toBe(0x00EFFFFF);
    // NSActivityIdleSystemSleepDisabled is 1 << 20; it must be clear.
    expect(NS_ACTIVITY_USER_INITIATED_ALLOWING_IDLE_SYSTEM_SLEEP & (1 << 20)).toBe(0);
    expect(runtime.beginOptions).toEqual([0x00EFFFFF]);
    expect(runtime.calls).toEqual([
      'pool.push',
      'class:NSString.alloc',
      `string.initWithUTF8String:(${APP_NAP_ACTIVITY_REASON})`,
      'class:NSProcessInfo.processInfo',
      'processInfo.beginActivityWithOptions:reason:',
      'token.retain',
      'string.release',
      'pool.pop',
    ]);
  });

  it('ends the activity, then releases the token', async () => {
    const runtime = fakeRuntime();
    const { activity } = darwinActivity(runtime);
    await activity.prepare();
    activity.begin();
    runtime.calls.length = 0;
    activity.end();
    expect(activity.state()).toBe('none');
    expect(runtime.calls).toEqual([
      'pool.push',
      'class:NSProcessInfo.processInfo',
      'processInfo.endActivity:(token)',
      'token.release',
      'pool.pop',
    ]);
  });

  it('never holds two tokens, and an end with nothing held calls nothing', async () => {
    const runtime = fakeRuntime();
    const { activity } = darwinActivity(runtime);
    await activity.prepare();
    activity.end();
    activity.begin();
    activity.begin();
    expect(runtime.beginOptions).toHaveLength(1);
  });

  it('takes a begin that arrives before the load once the load lands', async () => {
    const runtime = fakeRuntime();
    const { activity, loadKoffi } = darwinActivity(runtime);
    activity.begin();
    expect(activity.state()).toBe('none');
    await activity.prepare();
    expect(loadKoffi).toHaveBeenCalledTimes(1);
    expect(activity.state()).toBe('held');
    expect(runtime.beginOptions).toHaveLength(1);
  });

  it('cancels that begin when an end arrives before the load lands', async () => {
    const runtime = fakeRuntime();
    const { activity } = darwinActivity(runtime);
    activity.begin();
    activity.end();
    await activity.prepare();
    expect(activity.state()).toBe('none');
    expect(runtime.beginOptions).toHaveLength(0);
  });

  it('reports a load failure once, then does nothing and reads failed', async () => {
    const reporter = fakeReporter();
    const failure = new Error('dlopen failed');
    const loadKoffi = vi.fn(async (): Promise<AppNapKoffi> => { throw failure; });
    const activity = createAppNapActivity({ platform: 'darwin', loadKoffi, reporter });
    activity.begin();
    await activity.prepare();
    activity.begin();
    activity.end();
    await activity.prepare();
    expect(activity.state()).toBe('failed');
    expect(loadKoffi).toHaveBeenCalledTimes(1);
    expect(reporter.report).toHaveBeenCalledTimes(1);
    expect(reporter.report).toHaveBeenCalledWith(failure, { tags: { stage: 'load' } });
  });

  it('treats a class the runtime does not have as a load failure', async () => {
    const runtime = fakeRuntime({ missingClass: 'NSProcessInfo' });
    const { activity, reporter } = darwinActivity(runtime);
    activity.begin();
    await activity.prepare();
    expect(activity.state()).toBe('failed');
    expect(runtime.beginOptions).toHaveLength(0);
    expect(reporter.report).toHaveBeenCalledWith(expect.any(Error), { tags: { stage: 'load' } });
  });

  it('passes a self-check after a begin and an end of its own, leaving nothing held', async () => {
    const runtime = fakeRuntime();
    const { activity } = darwinActivity(runtime);
    await expect(activity.selfCheck()).resolves.toEqual({ outcome: 'passed', errorName: null });
    expect(runtime.calls).toContain('processInfo.beginActivityWithOptions:reason:');
    expect(runtime.calls).toContain('processInfo.endActivity:(token)');
    expect(activity.state()).toBe('none');
  });

  it('leaves a held activity alone while a self-check runs its own', async () => {
    const runtime = fakeRuntime();
    const { activity } = darwinActivity(runtime);
    await activity.prepare();
    activity.begin();
    await expect(activity.selfCheck()).resolves.toEqual({ outcome: 'passed', errorName: null });
    expect(activity.state()).toBe('held');
    expect(runtime.beginOptions).toHaveLength(2);
  });

  it('fails a self-check by error name only, never the message', async () => {
    const failure = new TypeError('/private/path/that/must/not/leak');
    const loadKoffi = vi.fn(async (): Promise<AppNapKoffi> => { throw failure; });
    const activity = createAppNapActivity({ platform: 'darwin', loadKoffi, reporter: fakeReporter() });
    await expect(activity.selfCheck()).resolves.toEqual({ outcome: 'failed', errorName: 'TypeError' });
  });

  it('reports a throwing begin once as stage begin, reads failed, and never begins natively again', async () => {
    const failure = new RangeError('native begin failed');
    const runtime = fakeRuntime({ failOn: 'begin', failure });
    const { activity, reporter } = darwinActivity(runtime);
    await activity.prepare();
    activity.begin();
    expect(reporter.report).toHaveBeenCalledTimes(1);
    expect(reporter.report).toHaveBeenCalledWith(failure, { tags: { stage: 'begin' } });
    expect(activity.state()).toBe('failed');
    activity.begin();
    expect(runtime.beginOptions).toHaveLength(1);
    expect(reporter.report).toHaveBeenCalledTimes(1);
  });

  it('reports a throwing end as stage end and reads failed', async () => {
    const failure = new TypeError('native end failed');
    const runtime = fakeRuntime({ failOn: 'end', failure });
    const { activity, reporter } = darwinActivity(runtime);
    await activity.prepare();
    activity.begin();
    expect(activity.state()).toBe('held');
    activity.end();
    expect(reporter.report).toHaveBeenCalledTimes(1);
    expect(reporter.report).toHaveBeenCalledWith(failure, { tags: { stage: 'end' } });
    expect(activity.state()).toBe('failed');
  });

  it('reports a throw inside the self-check as stage check, by class name only', async () => {
    const failure = new RangeError('/private/path/that/must/not/leak');
    const { activity, reporter } = darwinActivity(fakeRuntime({ failOn: 'begin', failure }));
    await expect(activity.selfCheck()).resolves.toEqual({ outcome: 'failed', errorName: 'RangeError' });
    expect(reporter.report).toHaveBeenCalledWith(failure, { tags: { stage: 'check' } });
    expect(activity.state()).toBe('failed');
  });

  it('names a thrown non-Error NonError, and an Error whose name is not a class name Error', async () => {
    const nonError = darwinActivity(fakeRuntime({ failOn: 'begin', failure: 'a thrown string' }));
    await expect(nonError.activity.selfCheck()).resolves.toEqual({ outcome: 'failed', errorName: 'NonError' });

    for (const badName of ['fix: the billing/export', 'a/b']) {
      const oddlyNamed = Object.assign(new Error('x'), { name: badName });
      const odd = darwinActivity(fakeRuntime({ failOn: 'begin', failure: oddlyNamed }));
      await expect(odd.activity.selfCheck()).resolves.toEqual({ outcome: 'failed', errorName: 'Error' });
    }
  });

  it('answers a later self-check with the first failure\'s name, without running the native calls again', async () => {
    const runtime = fakeRuntime({ failOn: 'begin', failure: new TypeError('first') });
    const { activity } = darwinActivity(runtime);
    await activity.prepare();
    activity.begin();
    expect(runtime.beginOptions).toHaveLength(1);
    await expect(activity.selfCheck()).resolves.toEqual({ outcome: 'failed', errorName: 'TypeError' });
    await expect(activity.selfCheck()).resolves.toEqual({ outcome: 'failed', errorName: 'TypeError' });
    expect(runtime.beginOptions).toHaveLength(1);
  });
});

describe('the state the activity tells its process (onStateChange)', () => {
  // A worker posts each change to main, which puts it in that worker's crash or
  // stall report (DESKTOP-63, DESKTOP-43): the process is not answering then.
  it('tells its first state at creation, then each change once: held, none', async () => {
    const runtime = fakeRuntime();
    const told: string[] = [];
    const activity = createAppNapActivity({ platform: 'darwin', loadKoffi: async () => runtime.koffi, reporter: fakeReporter(), onStateChange: (state) => told.push(state) });
    expect(told).toEqual(['none']);
    activity.begin();
    await activity.prepare();
    activity.begin();
    activity.end();
    activity.end();
    expect(told).toEqual(['none', 'held', 'none']);
  });

  it('tells failed when the load fails, and when a begin throws', async () => {
    const loadFailed: string[] = [];
    const failingLoad = createAppNapActivity({
      platform: 'darwin',
      loadKoffi: async (): Promise<AppNapKoffi> => { throw new Error('dlopen failed'); },
      reporter: fakeReporter(),
      onStateChange: (state) => loadFailed.push(state),
    });
    failingLoad.begin();
    await failingLoad.prepare();
    expect(loadFailed).toEqual(['none', 'failed']);

    const beginFailed: string[] = [];
    const runtime = fakeRuntime({ failOn: 'begin', failure: new Error('begin failed') });
    const failingBegin = createAppNapActivity({ platform: 'darwin', loadKoffi: async () => runtime.koffi, reporter: fakeReporter(), onStateChange: (state) => beginFailed.push(state) });
    await failingBegin.prepare();
    failingBegin.begin();
    expect(beginFailed).toEqual(['none', 'failed']);
  });

  // Red-green: drop the `tellState()` after `markFailed` in the self-check's catch and the
  // process is never told, so the worker's crash report still says `none` after a failed check.
  it('tells failed when the self-check\'s native begin throws', async () => {
    const told: string[] = [];
    const runtime = fakeRuntime({ failOn: 'begin', failure: new TypeError('check begin failed') });
    const activity = createAppNapActivity({ platform: 'darwin', loadKoffi: async () => runtime.koffi, reporter: fakeReporter(), onStateChange: (state) => told.push(state) });
    await expect(activity.selfCheck()).resolves.toEqual({ outcome: 'failed', errorName: 'TypeError' });
    expect(told).toEqual(['none', 'failed']);
  });

  it('tells unsupported once off macOS', () => {
    const told: string[] = [];
    const activity = createAppNapActivity({ platform: 'linux', loadKoffi: async () => fakeRuntime().koffi, reporter: fakeReporter(), onStateChange: (state) => told.push(state) });
    activity.begin();
    activity.end();
    expect(told).toEqual(['unsupported']);
  });
});

describe('the SDK check script helpers (scripts/check-ns-activity-options.mjs)', () => {
  it('throws when the source holds no options declaration', () => {
    expect(() => sourceOptionsValue('const x = 1')).toThrow(/No NS_ACTIVITY_USER_INITIATED_ALLOWING_IDLE_SYSTEM_SLEEP declaration/);
  });

  it('reads the two hex values the SDK program prints', () => {
    expect(parseProgramOutput('efffff\n100000\n')).toEqual({ allowingIdleSleep: 0xefffffn, idleSleepDisabled: 0x100000n });
  });

  it.each([
    ['one value', 'efffff\n'],
    ['three values', 'efffff\n100000\n1\n'],
    ['a non-hex token', 'efffff\nzzz\n'],
    ['no output', ''],
  ])('throws for %s', (_name, stdout) => {
    expect(() => parseProgramOutput(stdout)).toThrow(/not two hex values/);
  });
});

describe('the SDK check on the macOS smoke legs (scripts/check-ns-activity-options.mjs)', () => {
  // The check compares the SDK header with the number it reads from this source
  // file. A rename it no longer finds would fail it only on a Mac, so pin it here.
  it('reads the same options value the module passes', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../src/main/platform/app-nap-activity.ts'), 'utf8');
    expect(sourceOptionsValue(source)).toBe(BigInt(NS_ACTIVITY_USER_INITIATED_ALLOWING_IDLE_SYSTEM_SLEEP));
  });

  it('asks the header for the value and for the idle-sleep bit it must leave clear', () => {
    expect(PROGRAM).toContain('NSActivityUserInitiatedAllowingIdleSystemSleep');
    expect(PROGRAM).toContain('NSActivityIdleSystemSleepDisabled');
  });
});

describe('the App Nap activity off macOS', () => {
  it.each(['win32', 'linux'] as const)('never loads koffi on %s and reads unsupported', async (platform) => {
    const loadKoffi = vi.fn(async () => fakeRuntime().koffi);
    const reporter = fakeReporter();
    const activity = createAppNapActivity({ platform, loadKoffi, reporter });
    activity.begin();
    activity.end();
    await activity.prepare();
    await expect(activity.selfCheck()).resolves.toEqual({ outcome: 'unsupported', errorName: null });
    expect(loadKoffi).not.toHaveBeenCalled();
    expect(reporter.report).not.toHaveBeenCalled();
    expect(activity.state()).toBe('unsupported');
  });
});
