/**
 * What keeps the computer from idle-sleeping while Stay awake holds (task #1241).
 * `stay-awake-holder.ts` decides when; this decides how, per platform.
 *
 * macOS and Linux use Electron's `powerSaveBlocker.start('prevent-app-suspension')`.
 * On macOS Chromium makes it a `kIOPMAssertionTypeNoIdleSleep` assertion named
 * "Electron" (Electron passes its product name and takes no reason). On Linux
 * Chromium tries the XDG portal (sandboxed builds only), then
 * `org.gnome.SessionManager.Inhibit`, then `org.freedesktop.PowerManagement.Inhibit`,
 * and silently does nothing on a desktop that offers neither.
 *
 * Windows does not use it. Chromium maps `prevent-app-suspension` to
 * `PowerRequestExecutionRequired` only, and Microsoft's `PowerSetRequest` docs say
 * that implies `PowerRequestSystemRequired` only on S3 systems, so a Modern
 * Standby laptop would still idle-sleep. Main makes a system-required power request
 * itself, through koffi (already shipped unpacked for the pty host's Windows
 * reader), with a reason that names Kangentic in `powercfg /requests`. A failed
 * load or call is reported once and the blocker falls back to Electron's, which
 * still keeps an S3 machine awake.
 *
 * No `electron` import: the caller hands in `powerSaveBlocker`, so the unit tests
 * run without Electron.
 */

/** Where a failure happened, sent as the report's `stage` tag. */
export type StayAwakeFailureStage = 'load' | 'start' | 'stop' | 'holder';

/** What Stay awake reports through. A `ChokepointReporter` is one. */
export interface StayAwakeFailureReporter {
  report(error: unknown, options: { tags: { stage: StayAwakeFailureStage } }): unknown;
}

/** What the OS lists as the reason on Windows. Fixed text, never a task or project name. */
export const STAY_AWAKE_REASON = 'Kangentic: an agent is running';

/** `POWER_REQUEST_TYPE` values from `winnt.h`. */
export const POWER_REQUEST_SYSTEM_REQUIRED = 1;
/** `POWER_REQUEST_CONTEXT_VERSION` and `POWER_REQUEST_CONTEXT_SIMPLE_STRING` from `minwinbase.h`. */
export const POWER_REQUEST_CONTEXT_VERSION = 0;
export const POWER_REQUEST_CONTEXT_SIMPLE_STRING = 0x1;

/**
 * The exact kernel32 prototypes the Windows blocker binds. Each returns a Win32
 * `BOOL`, a 4-byte int that is nonzero on success, so it is read as `int`.
 */
export const KERNEL32_PROTOTYPES = {
  createRequest: 'void * __stdcall PowerCreateRequest(KANGENTIC_REASON_CONTEXT *context)',
  setRequest: 'int __stdcall PowerSetRequest(void *request, int requestType)',
  clearRequest: 'int __stdcall PowerClearRequest(void *request, int requestType)',
  closeHandle: 'int __stdcall CloseHandle(void *handle)',
} as const;

export type StayAwakeBlockerState = 'held' | 'none' | 'failed';

export interface StayAwakeBlocker {
  hold(): void;
  release(): void;
  state(): StayAwakeBlockerState;
}

/** The part of Electron's `powerSaveBlocker` this module uses. */
export interface PowerSaveBlockerLike {
  start(type: 'prevent-app-suspension'): number;
  stop(id: number): void;
}

/** Electron's blocker: one id while held. */
export function createElectronStayAwakeBlocker(powerSaveBlocker: PowerSaveBlockerLike): StayAwakeBlocker {
  let blockerId: number | null = null;
  return {
    hold() {
      if (blockerId !== null) return;
      blockerId = powerSaveBlocker.start('prevent-app-suspension');
    },
    release() {
      if (blockerId === null) return;
      const heldId = blockerId;
      blockerId = null;
      powerSaveBlocker.stop(heldId);
    },
    state() {
      return blockerId !== null ? 'held' : 'none';
    },
  };
}

type NativeFunction = (...args: unknown[]) => unknown;

/** The part of koffi the Windows blocker uses. */
export interface StayAwakeKoffi {
  load(path: string): { func(definition: string): NativeFunction };
  struct(name: string, definition: Record<string, unknown>): unknown;
  union(name: string, definition: Record<string, unknown>): unknown;
}

/** The power request calls, bound. */
export interface PowerRequestBindings {
  createRequest(): unknown;
  setRequest(request: unknown): boolean;
  clearRequest(request: unknown): boolean;
  /** Frees the request object, which ends every request still set on it. */
  closeRequest(request: unknown): boolean;
}

/** Bind kernel32's power request calls. Throws when the load fails. */
export function loadPowerRequestBindings(koffi: StayAwakeKoffi): PowerRequestBindings {
  const kernel32 = koffi.load('kernel32.dll');
  const detailed = koffi.struct('KANGENTIC_REASON_DETAILED', {
    LocalizedReasonModule: 'void *',
    LocalizedReasonId: 'uint32',
    ReasonStringCount: 'uint32',
    ReasonStrings: 'void *',
  });
  // The union is declared whole so REASON_CONTEXT's size matches the header.
  const reason = koffi.union('KANGENTIC_REASON_UNION', { Detailed: detailed, SimpleReasonString: 'void *' });
  koffi.struct('KANGENTIC_REASON_CONTEXT', { Version: 'uint32', Flags: 'uint32', Reason: reason });
  const powerCreateRequest = kernel32.func(KERNEL32_PROTOTYPES.createRequest);
  const powerSetRequest = kernel32.func(KERNEL32_PROTOTYPES.setRequest);
  const powerClearRequest = kernel32.func(KERNEL32_PROTOTYPES.clearRequest);
  const closeHandle = kernel32.func(KERNEL32_PROTOTYPES.closeHandle);
  // UTF-16 with its terminator, kept referenced for the life of the request.
  const reasonText = Buffer.from(`${STAY_AWAKE_REASON}\0`, 'utf16le');
  return {
    createRequest() {
      const request = powerCreateRequest({
        Version: POWER_REQUEST_CONTEXT_VERSION,
        Flags: POWER_REQUEST_CONTEXT_SIMPLE_STRING,
        Reason: { SimpleReasonString: reasonText },
      });
      // A failed create returns INVALID_HANDLE_VALUE, which the first PowerSetRequest
      // then refuses, so that failure surfaces there.
      if (request === null || request === undefined) throw new Error('PowerCreateRequest returned no handle');
      return request;
    },
    setRequest(request) {
      return powerSetRequest(request, POWER_REQUEST_SYSTEM_REQUIRED) !== 0;
    },
    clearRequest(request) {
      return powerClearRequest(request, POWER_REQUEST_SYSTEM_REQUIRED) !== 0;
    },
    closeRequest(request) {
      return closeHandle(request) !== 0;
    },
  };
}

export interface Win32PowerRequestBlockerOptions {
  /** koffi, imported lazily. Called at most once. */
  loadKoffi: () => Promise<StayAwakeKoffi>;
  /** What to use when koffi or a call fails. */
  fallback: StayAwakeBlocker;
  reporter: StayAwakeFailureReporter;
}

/** A system-required power request, made through koffi, with Electron's blocker as the fallback. */
export function createWin32PowerRequestBlocker(options: Win32PowerRequestBlockerOptions): StayAwakeBlocker {
  // Named `*Reporter`: the catch-site scan (`error-reporting-scan.ts`) keys on it.
  const powerRequestReporter = options.reporter;
  let bindings: PowerRequestBindings | null = null;
  let request: unknown = null;
  let loading: Promise<void> | null = null;
  let failed = false;
  let wanted = false;
  let held = false;

  /**
   * A failed set or clear can leave the request set, which would keep the
   * computer awake until the app quits. Closing the handle ends it.
   */
  const discardRequest = (): void => {
    if (!bindings || request === null) return;
    const abandoned = request;
    request = null;
    try {
      if (!bindings.closeRequest(abandoned)) throw new Error('CloseHandle failed');
    } catch (error) {
      powerRequestReporter.report(error, { tags: { stage: 'stop' } });
    }
  };

  /** After a failure the fallback takes over whatever was asked for last. */
  const switchToFallback = (): void => {
    discardRequest();
    failed = true;
    held = false;
    apply();
  };

  // States: loading (no bindings yet, not failed), ready (bindings), failed
  // (the fallback holds whatever is wanted from then on).
  const apply = (): void => {
    if (failed) {
      if (wanted) options.fallback.hold();
      else options.fallback.release();
      return;
    }
    if (!bindings) return;
    try {
      if (wanted && !held) {
        request ??= bindings.createRequest();
        if (!bindings.setRequest(request)) throw new Error('PowerSetRequest failed');
        held = true;
      } else if (!wanted && held) {
        held = false;
        if (!bindings.clearRequest(request)) throw new Error('PowerClearRequest failed');
      }
    } catch (error) {
      powerRequestReporter.report(error, { tags: { stage: wanted ? 'start' : 'stop' } });
      switchToFallback();
    }
  };

  const load = (): void => {
    loading ??= (async () => {
      try {
        bindings = loadPowerRequestBindings(await options.loadKoffi());
      } catch (error) {
        powerRequestReporter.report(error, { tags: { stage: 'load' } });
        switchToFallback();
        return;
      }
      apply();
    })();
  };

  return {
    hold() {
      wanted = true;
      if (bindings || failed) apply();
      else load();
    },
    release() {
      wanted = false;
      apply();
    },
    state() {
      if (failed) return options.fallback.state() === 'held' ? 'held' : 'failed';
      return held ? 'held' : 'none';
    },
  };
}

/** koffi through a lazy import, on win32 only. */
export async function importKoffiForStayAwake(): Promise<StayAwakeKoffi> {
  // A CommonJS package imported dynamically from the CJS bundle arrives with its
  // exports under `default`; vitest hands them over directly.
  const imported = await import('koffi');
  const koffi: Pick<typeof import('koffi'), 'load' | 'struct' | 'union'> = imported.default ?? imported;
  return koffi;
}

export interface StayAwakeBlockerOptions {
  platform: NodeJS.Platform;
  powerSaveBlocker: PowerSaveBlockerLike;
  reporter: StayAwakeFailureReporter;
  loadKoffi?: () => Promise<StayAwakeKoffi>;
}

/** The blocker for this platform. */
export function createStayAwakeBlocker(options: StayAwakeBlockerOptions): StayAwakeBlocker {
  const electronBlocker = createElectronStayAwakeBlocker(options.powerSaveBlocker);
  if (options.platform !== 'win32') return electronBlocker;
  return createWin32PowerRequestBlocker({
    loadKoffi: options.loadKoffi ?? importKoffiForStayAwake,
    fallback: electronBlocker,
    reporter: options.reporter,
  });
}
