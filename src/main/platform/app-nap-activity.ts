/**
 * One `NSProcessInfo` activity on macOS, which takes the process out of App Nap
 * while it is held (Sentry DESKTOP-63 and DESKTOP-43, GitHub #991).
 *
 * Apple's energy guide says an app that holds an `NSProcessInfo` activity is not
 * eligible for App Nap. On macOS 27 a hidden or locked app was measured clamped
 * about 30 s after it left sight: every thread at priority 4, main's timers 16 to
 * 24 s late. The activity is `NSActivityUserInitiatedAllowingIdleSystemSleep`, so
 * the Mac still idle-sleeps. `app-nap-holder.ts` decides when it is held.
 *
 * The call goes through koffi, which already ships unpacked for the pty host's
 * macOS process readers, so there is no new native addon. koffi is imported
 * lazily and only on darwin. Each `objc_msgSend` shape gets its own exact
 * prototype, because arm64 passes a variadic call's arguments differently.
 *
 * A failed load, begin or end is reported once and the module turns into a
 * no-op for the rest of the run.
 *
 * Main, the pty host and the retrieval worker each hold one (the host's threads
 * were clamped too in DESKTOP-43, and on 0.66.0 the worker, then the only one
 * without, went unscheduled in DESKTOP-63), so this module imports nothing
 * main-only: the caller hands it a reporter. Main's is a chokepoint reporter
 * (`app-nap-main.ts`); the host and the worker relay a fixed code, since
 * neither can import Sentry. Each worker also tells main its state as it
 * changes (`onStateChange`), for its crash or stall report.
 */

import { errorNameOf } from '../../shared/error-reporting/handled-error-copy';

/** `NSActivityUserInitiated & ~NSActivityIdleSystemSleepDisabled` from `NSProcessInfo.h`:
 *  `(0x00FFFFFF | 1 << 20) & ~(1 << 20)`. */
export const NS_ACTIVITY_USER_INITIATED_ALLOWING_IDLE_SYSTEM_SLEEP = 0x00EFFFFF;

/** What the activity says it is for. Fixed text, never a task or project name. */
export const APP_NAP_ACTIVITY_REASON = 'Kangentic agent working';

export const LIBOBJC_PATH = '/usr/lib/libobjc.A.dylib';
export const FOUNDATION_PATH = '/System/Library/Frameworks/Foundation.framework/Foundation';

/** The exact prototypes this module binds. One `objc_msgSend` per call shape. */
export const OBJC_PROTOTYPES = {
  getClass: 'void *objc_getClass(const char *name)',
  registerSelector: 'void *sel_registerName(const char *name)',
  poolPush: 'void *objc_autoreleasePoolPush()',
  poolPop: 'void objc_autoreleasePoolPop(void *pool)',
  /** `processInfo`, `alloc`, `retain`. */
  sendObject: 'void *objc_msgSend(void *receiver, void *selector)',
  /** `initWithUTF8String:`. */
  sendString: 'void *objc_msgSend(void *receiver, void *selector, const char *text)',
  /** `beginActivityWithOptions:reason:`. `NSActivityOptions` is `uint64_t`. */
  sendBegin: 'void *objc_msgSend(void *receiver, void *selector, uint64_t options, void *reason)',
  /** `endActivity:`, `release`. */
  sendVoid: 'void objc_msgSend(void *receiver, void *selector, void *argument)',
} as const;

/** The `app_nap_activity` run-state tag is main's state, read when an event is sent. */
export type AppNapActivityState = 'held' | 'none' | 'unsupported' | 'failed';

/**
 * A worker's state as main last heard it (`onStateChange`). `unreported` until
 * the first word: a worker that never ran its first task (Sentry DESKTOP-63's
 * ready timeouts) must not read as `none`.
 */
export type ProcessAppNapState = AppNapActivityState | 'unreported';

const PROCESS_APP_NAP_STATES: ReadonlySet<string> = new Set<ProcessAppNapState>(['held', 'none', 'unsupported', 'failed', 'unreported']);

/** Whether a value from another process is one of the fixed states. */
export function isProcessAppNapState(value: unknown): value is ProcessAppNapState {
  return typeof value === 'string' && PROCESS_APP_NAP_STATES.has(value);
}

/** Where a failure happened, sent as the report's `stage` tag. */
export type AppNapFailureStage = 'load' | 'begin' | 'end' | 'check' | 'holder';

/** What this module reports through. A `ChokepointReporter` is one. */
export interface AppNapFailureReporter {
  report(error: unknown, options: { tags: { stage: AppNapFailureStage } }): unknown;
}

/** How a self-check went, with the error's class name (never its message) when it failed. */
export interface AppNapCheckResult {
  outcome: 'passed' | 'failed' | 'unsupported';
  errorName: string | null;
}

type NativeFunction = (...args: unknown[]) => unknown;

/** The part of koffi this module uses. */
export interface AppNapKoffi {
  load(path: string): { func(definition: string): NativeFunction };
}

/** The begin and end calls, bound. A token is a retained `NSObject` pointer. */
export interface AppNapBindings {
  begin(): unknown;
  end(token: unknown): void;
}

function requirePointer(value: unknown, what: string): unknown {
  if (value === null || value === undefined) throw new Error(`${what} returned null`);
  return value;
}

/** Bind libobjc's calls and resolve the class and selectors. Throws when any is missing. */
export function loadAppNapBindings(koffi: AppNapKoffi): AppNapBindings {
  const objc = koffi.load(LIBOBJC_PATH);
  // Loading Foundation registers NSProcessInfo and NSString with the runtime.
  koffi.load(FOUNDATION_PATH);
  const getClass = objc.func(OBJC_PROTOTYPES.getClass);
  const registerSelector = objc.func(OBJC_PROTOTYPES.registerSelector);
  const poolPush = objc.func(OBJC_PROTOTYPES.poolPush);
  const poolPop = objc.func(OBJC_PROTOTYPES.poolPop);
  const sendObject = objc.func(OBJC_PROTOTYPES.sendObject);
  const sendString = objc.func(OBJC_PROTOTYPES.sendString);
  const sendBegin = objc.func(OBJC_PROTOTYPES.sendBegin);
  const sendVoid = objc.func(OBJC_PROTOTYPES.sendVoid);

  const processInfoClass = requirePointer(getClass('NSProcessInfo'), 'objc_getClass(NSProcessInfo)');
  const stringClass = requirePointer(getClass('NSString'), 'objc_getClass(NSString)');
  const selectors = {
    processInfo: requirePointer(registerSelector('processInfo'), 'sel_registerName(processInfo)'),
    alloc: requirePointer(registerSelector('alloc'), 'sel_registerName(alloc)'),
    initWithUTF8String: requirePointer(registerSelector('initWithUTF8String:'), 'sel_registerName(initWithUTF8String:)'),
    beginActivity: requirePointer(registerSelector('beginActivityWithOptions:reason:'), 'sel_registerName(beginActivityWithOptions:reason:)'),
    endActivity: requirePointer(registerSelector('endActivity:'), 'sel_registerName(endActivity:)'),
    retain: requirePointer(registerSelector('retain'), 'sel_registerName(retain)'),
    release: requirePointer(registerSelector('release'), 'sel_registerName(release)'),
  };
  const processInfo = (): unknown => requirePointer(sendObject(processInfoClass, selectors.processInfo), '[NSProcessInfo processInfo]');

  return {
    begin() {
      // The token comes back autoreleased. A pool of our own makes that safe
      // whatever the caller's thread state, and the retain inside it keeps the
      // token past the pop.
      const pool = poolPush();
      try {
        const reason = requirePointer(
          sendString(requirePointer(sendObject(stringClass, selectors.alloc), '[NSString alloc]'), selectors.initWithUTF8String, APP_NAP_ACTIVITY_REASON),
          '[NSString initWithUTF8String:]',
        );
        try {
          const token = requirePointer(
            sendBegin(processInfo(), selectors.beginActivity, NS_ACTIVITY_USER_INITIATED_ALLOWING_IDLE_SYSTEM_SLEEP, reason),
            'beginActivityWithOptions:reason:',
          );
          return requirePointer(sendObject(token, selectors.retain), '[token retain]');
        } finally {
          sendVoid(reason, selectors.release, null);
        }
      } finally {
        poolPop(pool);
      }
    },
    end(token) {
      const pool = poolPush();
      try {
        sendVoid(processInfo(), selectors.endActivity, token);
        sendVoid(token, selectors.release, null);
      } finally {
        poolPop(pool);
      }
    },
  };
}

export interface AppNapActivity {
  /** Ask for the activity to be held. Loads the bindings on first use. */
  begin(): void;
  /** Ask for it to end. Cancels a begin still waiting on the load. */
  end(): void;
  state(): AppNapActivityState;
  /** Load the bindings once. Resolves whether or not the load worked. */
  prepare(): Promise<void>;
  /** Begin and end one activity of its own, leaving the held one alone. */
  selfCheck(): Promise<AppNapCheckResult>;
}

export interface AppNapActivityOptions {
  platform: NodeJS.Platform;
  /** koffi, imported lazily. Called only on darwin, and once. */
  loadKoffi: () => Promise<AppNapKoffi>;
  reporter: AppNapFailureReporter;
  /**
   * Told the state at creation and whenever it changes. A worker posts it to
   * main, which keeps it for that worker's crash or stall report: a process
   * that is not answering cannot be asked then.
   */
  onStateChange?: (state: AppNapActivityState) => void;
}

/** koffi through a lazy import, for each process that holds an activity. */
export async function importKoffiForAppNap(): Promise<AppNapKoffi> {
  const imported = await import('koffi');
  return imported.default ?? imported;
}

export function createAppNapActivity(options: AppNapActivityOptions): AppNapActivity {
  const supported = options.platform === 'darwin';
  // Named `*Reporter`: the catch-site scan (`error-reporting-scan.ts`) keys on it.
  const activityReporter = options.reporter;
  let bindings: AppNapBindings | null = null;
  let preparing: Promise<void> | null = null;
  let failed = false;
  let failedErrorName: string | null = null;
  let wanted = false;
  let token: unknown = null;

  const state = (): AppNapActivityState => {
    if (!supported) return 'unsupported';
    if (failed) return 'failed';
    return token !== null ? 'held' : 'none';
  };

  let lastToldState: AppNapActivityState | null = null;
  /** Tell `onStateChange` the state when it differs from what it was last told. */
  const tellState = (): void => {
    const current = state();
    if (current === lastToldState) return;
    lastToldState = current;
    options.onStateChange?.(current);
  };

  const markFailed = (error: unknown): void => {
    failed = true;
    failedErrorName ??= errorNameOf(error);
  };

  /** Bring the held token in line with what was asked for. */
  const apply = (): void => {
    if (failed || !bindings) return;
    if (wanted && token === null) {
      try {
        token = bindings.begin();
      } catch (error) {
        markFailed(error);
        activityReporter.report(error, { tags: { stage: 'begin' } });
      }
      return;
    }
    if (!wanted && token !== null) {
      const heldToken = token;
      token = null;
      try {
        bindings.end(heldToken);
      } catch (error) {
        markFailed(error);
        activityReporter.report(error, { tags: { stage: 'end' } });
      }
    }
  };

  const prepare = (): Promise<void> => {
    if (!supported) return Promise.resolve();
    preparing ??= (async () => {
      try {
        bindings = loadAppNapBindings(await options.loadKoffi());
      } catch (error) {
        markFailed(error);
        activityReporter.report(error, { tags: { stage: 'load' } });
        tellState();
        return;
      }
      apply();
      tellState();
    })();
    return preparing;
  };

  // The first word, so a worker's state is known from its start.
  tellState();

  return {
    begin() {
      if (!supported || failed) return;
      wanted = true;
      if (bindings) {
        apply();
        tellState();
      } else {
        void prepare();
      }
    },
    end() {
      if (!supported) return;
      wanted = false;
      apply();
      tellState();
    },
    state,
    prepare,
    async selfCheck() {
      if (!supported) return { outcome: 'unsupported', errorName: null };
      await prepare();
      if (failed || !bindings) return { outcome: 'failed', errorName: failedErrorName ?? 'Error' };
      try {
        bindings.end(bindings.begin());
      } catch (error) {
        markFailed(error);
        activityReporter.report(error, { tags: { stage: 'check' } });
        tellState();
        return { outcome: 'failed', errorName: errorNameOf(error) };
      }
      return { outcome: 'passed', errorName: null };
    },
  };
}
