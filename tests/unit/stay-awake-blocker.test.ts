/**
 * Stay awake's per-platform blocker (task #1241).
 *
 * What a user loses if this goes: on Windows, Electron's `powerSaveBlocker`
 * makes only an execution-required power request, which a Modern Standby
 * laptop ignores for idle sleep, so the Windows blocker must ask for a
 * system-required request itself. No CI runner is a Modern Standby machine, so
 * this is the only check that the request type stays right. Drives the real
 * blocker against a fake koffi and a fake `powerSaveBlocker`.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  createStayAwakeBlocker,
  createElectronStayAwakeBlocker,
  KERNEL32_PROTOTYPES,
  POWER_REQUEST_SYSTEM_REQUIRED,
  POWER_REQUEST_CONTEXT_SIMPLE_STRING,
  STAY_AWAKE_REASON,
  type StayAwakeKoffi,
} from '../../src/main/platform/stay-awake-blocker';

function fakePowerSaveBlocker() {
  let next = 1;
  const started = new Set<number>();
  return {
    started,
    start: vi.fn(() => { const id = next++; started.add(id); return id; }),
    stop: vi.fn((id: number) => { started.delete(id); }),
  };
}

interface Kernel32Calls {
  create: Array<{ Version: number; Flags: number; Reason: { SimpleReasonString: Buffer } }>;
  set: Array<[unknown, number]>;
  clear: Array<[unknown, number]>;
  close: unknown[];
}

/** kernel32's calls return a Win32 BOOL: 1 on success, 0 on failure. */
function fakeKoffi(options: { setResult?: number; clearResult?: number; loadThrows?: boolean; createReturnsNull?: boolean } = {}) {
  const calls: Kernel32Calls = { create: [], set: [], clear: [], close: [] };
  const declarations: Array<{ kind: 'struct' | 'union' | 'func'; name: string; definition?: Record<string, unknown> }> = [];
  const handle = { handle: 'request' };
  const koffi: StayAwakeKoffi = {
    load(path) {
      if (options.loadThrows) throw new Error('no kernel32');
      expect(path).toBe('kernel32.dll');
      return {
        func(definition) {
          declarations.push({ kind: 'func', name: definition });
          if (definition === KERNEL32_PROTOTYPES.createRequest) {
            return (context: unknown) => { calls.create.push(context as Kernel32Calls['create'][number]); return options.createReturnsNull ? null : handle; };
          }
          if (definition === KERNEL32_PROTOTYPES.setRequest) {
            return (request: unknown, type: unknown) => { calls.set.push([request, type as number]); return options.setResult ?? 1; };
          }
          if (definition === KERNEL32_PROTOTYPES.clearRequest) {
            return (request: unknown, type: unknown) => { calls.clear.push([request, type as number]); return options.clearResult ?? 1; };
          }
          if (definition === KERNEL32_PROTOTYPES.closeHandle) {
            return (request: unknown) => { calls.close.push(request); return 1; };
          }
          throw new Error(`unexpected prototype ${definition}`);
        },
      };
    },
    struct: (name, definition) => { declarations.push({ kind: 'struct', name, definition }); return { struct: name }; },
    union: (name, definition) => { declarations.push({ kind: 'union', name, definition }); return { union: name }; },
  };
  return { koffi, calls, handle, declarations };
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('the Windows blocker', () => {
  it('makes one system-required request with the fixed reason, and clears it', async () => {
    const { koffi, calls, handle } = fakeKoffi();
    const powerSaveBlocker = fakePowerSaveBlocker();
    const blocker = createStayAwakeBlocker({ platform: 'win32', powerSaveBlocker, reporter: { report: vi.fn() }, loadKoffi: async () => koffi });

    blocker.hold();
    await settle();
    expect(blocker.state()).toBe('held');
    expect(calls.create).toHaveLength(1);
    expect(calls.create[0].Flags).toBe(POWER_REQUEST_CONTEXT_SIMPLE_STRING);
    expect(calls.create[0].Reason.SimpleReasonString.toString('utf16le')).toBe(`${STAY_AWAKE_REASON}\0`);
    expect(calls.set).toEqual([[handle, POWER_REQUEST_SYSTEM_REQUIRED]]);
    expect(POWER_REQUEST_SYSTEM_REQUIRED).toBe(1);

    blocker.release();
    blocker.hold();
    expect(calls.clear).toEqual([[handle, POWER_REQUEST_SYSTEM_REQUIRED]]);
    // The request is created once and reused.
    expect(calls.create).toHaveLength(1);
    expect(powerSaveBlocker.start).not.toHaveBeenCalled();
  });

  it('a release before koffi loads leaves nothing held', async () => {
    const { koffi, calls } = fakeKoffi();
    const blocker = createStayAwakeBlocker({ platform: 'win32', powerSaveBlocker: fakePowerSaveBlocker(), reporter: { report: vi.fn() }, loadKoffi: async () => koffi });
    blocker.hold();
    blocker.release();
    await settle();
    expect(calls.set).toHaveLength(0);
    expect(blocker.state()).toBe('none');
  });

  it('falls back to Electron when koffi fails to load, and reports once', async () => {
    const { koffi } = fakeKoffi({ loadThrows: true });
    const powerSaveBlocker = fakePowerSaveBlocker();
    const reporter = { report: vi.fn() };
    const blocker = createStayAwakeBlocker({ platform: 'win32', powerSaveBlocker, reporter, loadKoffi: async () => koffi });
    blocker.hold();
    await settle();
    expect(reporter.report).toHaveBeenCalledTimes(1);
    expect(reporter.report.mock.calls[0][1]).toEqual({ tags: { stage: 'load' } });
    expect(powerSaveBlocker.start).toHaveBeenCalledWith('prevent-app-suspension');
    expect(blocker.state()).toBe('held');
    blocker.release();
    expect(powerSaveBlocker.started.size).toBe(0);
  });

  it('falls back to Electron when PowerSetRequest fails', async () => {
    const { koffi } = fakeKoffi({ setResult: 0 });
    const powerSaveBlocker = fakePowerSaveBlocker();
    const reporter = { report: vi.fn() };
    const blocker = createStayAwakeBlocker({ platform: 'win32', powerSaveBlocker, reporter, loadKoffi: async () => koffi });
    blocker.hold();
    await settle();
    expect(reporter.report.mock.calls[0][1]).toEqual({ tags: { stage: 'start' } });
    expect(powerSaveBlocker.started.size).toBe(1);
  });

  it('closes the request handle when PowerSetRequest fails, so nothing stays set', async () => {
    const { koffi, calls, handle } = fakeKoffi({ setResult: 0 });
    const blocker = createStayAwakeBlocker({ platform: 'win32', powerSaveBlocker: fakePowerSaveBlocker(), reporter: { report: vi.fn() }, loadKoffi: async () => koffi });
    blocker.hold();
    await settle();
    expect(calls.close).toEqual([handle]);
  });

  it('a failed PowerClearRequest reports stop, closes the handle, and later holds use the fallback with no further set call', async () => {
    const { koffi, calls, handle } = fakeKoffi({ clearResult: 0 });
    const powerSaveBlocker = fakePowerSaveBlocker();
    const reporter = { report: vi.fn() };
    const blocker = createStayAwakeBlocker({ platform: 'win32', powerSaveBlocker, reporter, loadKoffi: async () => koffi });
    blocker.hold();
    await settle();
    expect(calls.set).toHaveLength(1);

    blocker.release();
    expect(reporter.report).toHaveBeenCalledTimes(1);
    expect(reporter.report.mock.calls[0][1]).toEqual({ tags: { stage: 'stop' } });
    expect(calls.close).toEqual([handle]);
    expect(powerSaveBlocker.start).not.toHaveBeenCalled();

    blocker.hold();
    expect(powerSaveBlocker.start).toHaveBeenCalledWith('prevent-app-suspension');
    expect(calls.set).toHaveLength(1);
    expect(blocker.state()).toBe('held');
  });

  it('a PowerCreateRequest that returns no handle reports start and falls back', async () => {
    const { koffi, calls } = fakeKoffi({ createReturnsNull: true });
    const powerSaveBlocker = fakePowerSaveBlocker();
    const reporter = { report: vi.fn() };
    const blocker = createStayAwakeBlocker({ platform: 'win32', powerSaveBlocker, reporter, loadKoffi: async () => koffi });
    blocker.hold();
    await settle();
    expect(reporter.report.mock.calls[0][1]).toEqual({ tags: { stage: 'start' } });
    expect(calls.set).toHaveLength(0);
    expect(powerSaveBlocker.start).toHaveBeenCalledTimes(1);
  });

  it('reports failed while nothing is wanted after a failure', async () => {
    const { koffi } = fakeKoffi({ clearResult: 0 });
    const blocker = createStayAwakeBlocker({ platform: 'win32', powerSaveBlocker: fakePowerSaveBlocker(), reporter: { report: vi.fn() }, loadKoffi: async () => koffi });
    blocker.hold();
    await settle();
    blocker.release();
    expect(blocker.state()).toBe('failed');
  });

  it('hold, release, hold while koffi is loading ends held with one create and one set', async () => {
    const { koffi, calls } = fakeKoffi();
    const powerSaveBlocker = fakePowerSaveBlocker();
    const blocker = createStayAwakeBlocker({ platform: 'win32', powerSaveBlocker, reporter: { report: vi.fn() }, loadKoffi: async () => koffi });
    blocker.hold();
    blocker.release();
    blocker.hold();
    await settle();
    expect(blocker.state()).toBe('held');
    expect(calls.create).toHaveLength(1);
    expect(calls.set).toHaveLength(1);
    expect(calls.clear).toHaveLength(0);
    expect(powerSaveBlocker.start).not.toHaveBeenCalled();
  });

  it('declares the REASON_CONTEXT layout before binding any function, with BOOL-sized returns', async () => {
    const { koffi, declarations } = fakeKoffi();
    const blocker = createStayAwakeBlocker({ platform: 'win32', powerSaveBlocker: fakePowerSaveBlocker(), reporter: { report: vi.fn() }, loadKoffi: async () => koffi });
    blocker.hold();
    await settle();

    const context = declarations.find((entry) => entry.kind === 'struct' && entry.name === 'KANGENTIC_REASON_CONTEXT');
    expect(context?.definition).toMatchObject({ Version: 'uint32', Flags: 'uint32' });
    expect(context?.definition?.Reason).toEqual({ union: 'KANGENTIC_REASON_UNION' });

    const reasonUnion = declarations.find((entry) => entry.kind === 'union' && entry.name === 'KANGENTIC_REASON_UNION');
    expect(reasonUnion?.definition).toMatchObject({ SimpleReasonString: 'void *' });
    expect(reasonUnion?.definition).toHaveProperty('Detailed');

    const firstFunc = declarations.findIndex((entry) => entry.kind === 'func');
    const lastLayout = declarations.map((entry) => entry.kind).lastIndexOf('struct');
    expect(firstFunc).toBeGreaterThan(-1);
    expect(lastLayout).toBeLessThan(firstFunc);
    expect(declarations.some((entry) => entry.kind === 'union')).toBe(true);
    expect(declarations.findIndex((entry) => entry.kind === 'union')).toBeLessThan(firstFunc);

    expect(KERNEL32_PROTOTYPES.createRequest).toContain('KANGENTIC_REASON_CONTEXT');
    for (const prototype of [KERNEL32_PROTOTYPES.setRequest, KERNEL32_PROTOTYPES.clearRequest, KERNEL32_PROTOTYPES.closeHandle]) {
      expect(prototype.startsWith('int ')).toBe(true);
    }
  });
});

describe('macOS and Linux', () => {
  it.each(['darwin', 'linux'] as const)('%s uses Electron\'s blocker and never loads koffi', (platform) => {
    const powerSaveBlocker = fakePowerSaveBlocker();
    const loadKoffi = vi.fn();
    const blocker = createStayAwakeBlocker({ platform, powerSaveBlocker, reporter: { report: vi.fn() }, loadKoffi });
    blocker.hold();
    blocker.hold();
    expect(powerSaveBlocker.start).toHaveBeenCalledTimes(1);
    blocker.release();
    expect(powerSaveBlocker.stop).toHaveBeenCalledWith(1);
    expect(loadKoffi).not.toHaveBeenCalled();
  });

  it('the Electron blocker releases only what it holds', () => {
    const powerSaveBlocker = fakePowerSaveBlocker();
    const blocker = createElectronStayAwakeBlocker(powerSaveBlocker);
    blocker.release();
    expect(powerSaveBlocker.stop).not.toHaveBeenCalled();
  });
});
