import { describe, it, expect } from 'vitest';
import type { ErrorEvent } from '@sentry/electron/main';
import {
  correctNativeCrashEvent,
  FOREIGN_CRASH_FINGERPRINT,
  FOREIGN_CRASH_MESSAGE,
  QUIT_BEGUN_CRASH_FINGERPRINT,
  readMinidumpIdentity,
  restoreOwnRendererProcessTag,
  type NativeCrashContext,
} from '../../src/main/analytics/native-crash-event';
import {
  buildMinidump,
  FFPROBE_MODULES,
  FOREIGN_ELECTRON_HELPER_MODULES,
  HEADLESS_SHELL_MODULES,
  LINUX_APP_MODULES,
  MACOS_APP_MODULES,
  WINDOWS_APP_MODULES,
} from '../fixtures/minidump-fixture';

const CRASH_TIME = '2026-09-08T14:46:43.000Z';
const CRASH_TIME_STAMP = Math.floor(Date.parse(CRASH_TIME) / 1000);

const MACOS_CONTEXT: NativeCrashContext = {
  installRoot: '/Applications/Kangentic.app/Contents',
  appExecutableName: 'Kangentic',
  appVersion: '0.39.0',
  caseInsensitivePaths: false,
  previousRun: null,
  shuttingDown: false,
};

const WINDOWS_CONTEXT: NativeCrashContext = {
  installRoot: 'C:\\Users\\dev\\AppData\\Local\\Programs\\Kangentic',
  appExecutableName: 'Kangentic.exe',
  appVersion: '0.39.0',
  caseInsensitivePaths: true,
  previousRun: null,
  shuttingDown: false,
};

const LINUX_CONTEXT: NativeCrashContext = {
  installRoot: '/opt/Kangentic',
  appExecutableName: 'kangentic',
  appVersion: '0.39.0',
  caseInsensitivePaths: false,
  previousRun: null,
  shuttingDown: false,
};

function nativeEvent(overrides: Partial<ErrorEvent> = {}): ErrorEvent {
  return {
    level: 'fatal',
    platform: 'native',
    release: 'Kangentic@0.39.0',
    tags: { 'event.environment': 'native', 'event.process': 'unknown' },
    breadcrumbs: [
      { category: 'electron', message: 'powerMonitor.newListener', timestamp: 1 },
      { category: 'electron', message: 'browser-window-focus', timestamp: 2 },
    ],
    contexts: {
      app: {
        app_name: 'Kangentic',
        app_version: '0.39.0',
        app_start_time: '2026-09-08T15:07:52.573Z',
        app_memory: 343990272,
        free_memory: 13662547968,
        app_arch: 'x64',
      },
    },
    ...overrides,
  } as ErrorEvent;
}

describe('readMinidumpIdentity', () => {
  it('reads module names, crashpad simple annotations, and the crash time', () => {
    const identity = readMinidumpIdentity(
      buildMinidump({
        modules: MACOS_APP_MODULES,
        simpleAnnotations: { _productName: 'Kangentic', _version: '0.38.0', prod: 'Electron' },
        timeDateStamp: CRASH_TIME_STAMP,
      })
    );

    expect(identity.ok).toBe(true);
    if (!identity.ok) return;
    expect(identity.moduleNames).toEqual(MACOS_APP_MODULES);
    expect(identity.mainModule).toBe('/Applications/Kangentic.app/Contents/MacOS/Kangentic');
    expect(identity.annotations._version).toBe('0.38.0');
    expect(identity.annotations._productName).toBe('Kangentic');
    expect(identity.crashTime?.toISOString()).toBe(CRASH_TIME);
  });

  it('accepts a module list right-justified by four bytes of padding', () => {
    const identity = readMinidumpIdentity(
      buildMinidump({ modules: FFPROBE_MODULES, moduleListSlack: 4, annotationDictionarySlack: 4, simpleAnnotations: { _version: '0.38.0' } })
    );

    expect(identity.ok).toBe(true);
    if (!identity.ok) return;
    expect(identity.moduleNames).toEqual(FFPROBE_MODULES);
    expect(identity.annotations._version).toBe('0.38.0');
  });

  it('reads a crashpad info block that predates the address_mask field', () => {
    const identity = readMinidumpIdentity(
      buildMinidump({
        modules: MACOS_APP_MODULES,
        simpleAnnotations: { _version: '0.38.0' },
        crashpadInfoSize: 52,
      })
    );

    expect(identity.ok).toBe(true);
    if (!identity.ok) return;
    expect(identity.annotations._version).toBe('0.38.0');
  });

  it('treats a zeroed annotation dictionary as absent rather than following it', () => {
    const identity = readMinidumpIdentity(
      buildMinidump({ modules: MACOS_APP_MODULES, simpleAnnotations: {} })
    );

    expect(identity.ok).toBe(true);
    if (!identity.ok) return;
    expect(identity.annotations).toEqual({});
    expect(identity.moduleNames).toEqual(MACOS_APP_MODULES);
  });

  it.each([
    ['a buffer under the truncated-upload floor', buildMinidump({ modules: FFPROBE_MODULES, minSize: 0 })],
    ['a wrong signature', buildMinidump({ modules: FFPROBE_MODULES, signature: 'PMDM' })],
    ['no module list stream', buildMinidump({ omitModuleList: true, simpleAnnotations: { _version: '0.38.0' } })],
    ['an odd module name length', buildMinidump({ modules: FFPROBE_MODULES, oddLengthModuleName: true })],
    ['pure garbage', Buffer.alloc(20000, 0x5a)],
  ])('refuses to decide on %s', (_label, data) => {
    const identity = readMinidumpIdentity(data);
    expect(identity.ok).toBe(false);
  });

  it('refuses a module list whose slack the record stride cannot explain', () => {
    // The format allows exactly zero or four bytes of right-justify padding
    // between the count and the array. A slack of two is neither, so the walk
    // must abort rather than read the array two bytes off. Pinning only
    // `ok: false` would also pass if the guard were deleted and the walk simply
    // failed some other way further down, so the reason is asserted too.
    const identity = readMinidumpIdentity(
      buildMinidump({ modules: FFPROBE_MODULES, moduleListSlack: 2 })
    );

    expect(identity.ok).toBe(false);
    if (identity.ok) return;
    expect(identity.reason).toMatch(/does not explain/);
  });
});

describe('correctNativeCrashEvent: crashes that are not ours', () => {
  it('reads as foreign an ffprobe crash that inherited our crash handler', () => {
    const identity = readMinidumpIdentity(
      buildMinidump({ modules: FFPROBE_MODULES, simpleAnnotations: { _version: '0.38.0' } })
    );
    const decision = correctNativeCrashEvent(nativeEvent(), identity, MACOS_CONTEXT);

    expect(decision.action).toBe('foreign');
    if (decision.action !== 'foreign') return;
    // A basename, never a path: the full one carries the crashing user's home.
    expect(decision.event.tags?.module).toBe('ffprobe');
  });

  it('reads as foreign a headless browser crash', () => {
    const identity = readMinidumpIdentity(buildMinidump({ modules: HEADLESS_SHELL_MODULES }));
    const decision = correctNativeCrashEvent(nativeEvent(), identity, MACOS_CONTEXT);

    expect(decision.action).toBe('foreign');
    if (decision.action !== 'foreign') return;
    expect(decision.event.tags?.module).toBe('chrome-headless-shell');
  });

  it('reads as foreign another Electron app\'s helper crash, which loads Electron Framework from its own bundle (DESKTOP-1D)', () => {
    // Every Electron app loads Electron Framework, so the framework alone says
    // nothing about whose crash this is. Here it sits under another project's
    // dev Electron.app, and Crashpad still stamped our _productName on the dump.
    const identity = readMinidumpIdentity(
      buildMinidump({
        modules: FOREIGN_ELECTRON_HELPER_MODULES,
        simpleAnnotations: { _productName: 'Kangentic', _version: '0.42.0' },
      })
    );
    const decision = correctNativeCrashEvent(nativeEvent(), identity, MACOS_CONTEXT);

    expect(decision.action).toBe('foreign');
    if (decision.action !== 'foreign') return;
    expect(decision.event.tags?.module).toBe('Electron Helper');
  });

  it('keeps a real macOS crash, which carries the same event.process tag as the two above', () => {
    const identity = readMinidumpIdentity(
      buildMinidump({ modules: MACOS_APP_MODULES, simpleAnnotations: {} })
    );
    const decision = correctNativeCrashEvent(nativeEvent(), identity, MACOS_CONTEXT);

    expect(decision.action).toBe('keep');
  });

  it('keeps a real Windows crash', () => {
    const identity = readMinidumpIdentity(buildMinidump({ modules: WINDOWS_APP_MODULES }));
    const decision = correctNativeCrashEvent(nativeEvent(), identity, WINDOWS_CONTEXT);

    expect(decision.action).toBe('keep');
  });

  it('keeps a crash from an install that has since moved, on the executable name alone', () => {
    const identity = readMinidumpIdentity(
      buildMinidump({ modules: ['/Users/dev/Applications/Kangentic.app/Contents/MacOS/Kangentic', '/usr/lib/dyld'] })
    );
    const decision = correctNativeCrashEvent(nativeEvent(), identity, MACOS_CONTEXT);

    expect(decision.action).toBe('keep');
  });

  it('keeps a dump whose module list is empty, which is an absent answer not a negative one', () => {
    const identity = readMinidumpIdentity(
      buildMinidump({ modules: [], simpleAnnotations: { _version: '0.38.0' } })
    );
    const decision = correctNativeCrashEvent(nativeEvent(), identity, MACOS_CONTEXT);

    expect(decision.action).toBe('keep');
  });

  it('keeps the event when the dump could not be read, rather than assuming it is foreign', () => {
    const decision = correctNativeCrashEvent(
      nativeEvent(),
      readMinidumpIdentity(Buffer.alloc(20000, 0x5a)),
      MACOS_CONTEXT
    );

    expect(decision.action).toBe('keep');
    if (decision.action !== 'keep') return;
    // Nothing was corrected either: an unreadable dump is evidence of nothing.
    expect(decision.event.breadcrumbs).toHaveLength(2);
    expect(decision.event.release).toBe('Kangentic@0.39.0');
    expect(decision.event.contexts?.native_crash).toBeUndefined();
  });
});

describe('correctNativeCrashEvent: the foreign crash warning', () => {
  function foreignWarning(event: ErrorEvent, modules: string[] = FFPROBE_MODULES): ErrorEvent {
    const identity = readMinidumpIdentity(
      buildMinidump({
        modules,
        simpleAnnotations: { _productName: 'SomeoneElse', _version: '9.9.9' },
        timeDateStamp: CRASH_TIME_STAMP,
      })
    );
    const decision = correctNativeCrashEvent(event, identity, MACOS_CONTEXT);
    expect(decision.action).toBe('foreign');
    return decision.event;
  }

  it('becomes one grouped warning rather than a fatal', () => {
    const event = foreignWarning(nativeEvent());

    expect(event.level).toBe('warning');
    expect(event.message).toBe(FOREIGN_CRASH_MESSAGE);
    expect(event.fingerprint).toEqual(FOREIGN_CRASH_FINGERPRINT);
    expect(event.tags?.module).toBe('ffprobe');
  });

  it('drops the tags and exception that describe some other process, and the dump\'s own Crashpad annotations', () => {
    const event = foreignWarning(
      nativeEvent({
        tags: { 'event.environment': 'native', 'event.process': 'utility', 'exit.reason': 'crashed' },
        exception: { values: [{ type: 'OutOfMemoryError', value: 'Renderer reached heap limit' }] },
        contexts: {
          electron: { details: { type: 'Utility' }, 'crashpad.prod': 'SomeoneElse', 'crashpad.ver': '9.9.9' },
        },
      })
    );

    expect(event.tags).toEqual({ 'event.environment': 'native', module: 'ffprobe' });
    expect(event.exception).toBeUndefined();
    expect(event.contexts?.electron).toEqual({ details: { type: 'Utility' } });
  });

  it('carries when the crash happened and whether it was found at startup, but never the other program\'s version', () => {
    const startupFound = foreignWarning(nativeEvent());
    const liveFound = foreignWarning(
      nativeEvent({ tags: { 'event.environment': 'native', 'exit.reason': 'crashed' } })
    );

    expect(startupFound.contexts?.native_crash).toEqual({
      crash_time: CRASH_TIME,
      uploaded_by_version: '0.39.0',
      found_at_startup: true,
    });
    expect(liveFound.contexts?.native_crash).toMatchObject({ found_at_startup: false });
  });

  it('names a user\'s own build output as user-binary, never by its file name, and carries no trail that could', () => {
    // The SDK records main's console as breadcrumbs, and SHELL_EXEC logs the
    // command it runs. On a live-found dump that trail is this session's, so it
    // can name the very binary the module tag withholds.
    const event = foreignWarning(
      nativeEvent({
        tags: { 'event.environment': 'native', 'exit.reason': 'crashed' },
        breadcrumbs: [
          {
            category: 'console',
            message: '[shell:exec] command="./target/debug/deps/secret_project-0123456789abcdef" cwd="/Users/dev/work/secret-project"',
            timestamp: 1,
          },
        ],
      }),
      ['/Users/dev/work/secret-project/target/debug/deps/secret_project-0123456789abcdef', '/usr/lib/dyld']
    );

    expect(event.tags?.module).toBe('user-binary');
    expect(event.breadcrumbs).toBeUndefined();
    expect(JSON.stringify(event)).not.toContain('secret');
  });
});

describe('correctNativeCrashEvent: isOurModule boundaries', () => {
  it('reads as foreign a sibling install whose path is a bare string prefix of ours but not a real subdirectory', () => {
    // A bare `startsWith` would read this as ours: '...\Programs\Kangentic' is a
    // string prefix of '...\Programs\KangenticBeta\...'. Neither module name
    // here matches the executable basename or is our bundle's Electron
    // Framework, so this only reads as foreign if the path-root check enforces a segment
    // boundary.
    const identity = readMinidumpIdentity(
      buildMinidump({
        modules: [
          'C:\\Users\\dev\\AppData\\Local\\Programs\\KangenticBeta\\KangenticBeta.exe',
          'C:\\Users\\dev\\AppData\\Local\\Programs\\KangenticBeta\\resources\\app.asar.unpacked\\node_modules\\node-pty\\prebuilds\\win32-x64\\conpty.node',
        ],
      })
    );
    const decision = correctNativeCrashEvent(nativeEvent(), identity, WINDOWS_CONTEXT);

    expect(decision.action).toBe('foreign');
  });

  it('keeps a module that is a genuine subdirectory of the install root', () => {
    const identity = readMinidumpIdentity(
      buildMinidump({
        modules: [
          'C:\\Users\\dev\\AppData\\Local\\Programs\\Kangentic\\resources\\app.asar.unpacked\\node_modules\\node-pty\\prebuilds\\win32-x64\\conpty.node',
        ],
      })
    );
    const decision = correctNativeCrashEvent(nativeEvent(), identity, WINDOWS_CONTEXT);

    expect(decision.action).toBe('keep');
  });

  it('keeps a helper crash from a moved Kangentic.app, on its bundle\'s Electron Framework alone', () => {
    // MACOS_APP_MODULES also carries our own executable, which short-circuits
    // the `.some()` first. This is our own GPU helper process running from a
    // relocated copy of the app, outside the configured install root and with a
    // basename that does not match the main executable, so only the
    // framework-inside-our-bundle branch fires.
    const identity = readMinidumpIdentity(
      buildMinidump({
        modules: [
          '/Users/dev/Downloads/Kangentic.app/Contents/Frameworks/Kangentic Helper (GPU).app/Contents/MacOS/Kangentic Helper (GPU)',
          '/Users/dev/Downloads/Kangentic.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework',
          '/usr/lib/dyld',
        ],
      })
    );
    const decision = correctNativeCrashEvent(nativeEvent(), identity, MACOS_CONTEXT);

    expect(decision.action).toBe('keep');
  });

  it('reads as foreign a bundle whose name only ends in ours', () => {
    // 'NotKangentic.app' ends in 'Kangentic.app', so the bundle match must
    // start at a path-segment boundary or this reads as ours.
    const identity = readMinidumpIdentity(
      buildMinidump({
        modules: [
          '/Users/dev/Downloads/NotKangentic.app/Contents/Frameworks/NotKangentic Helper.app/Contents/MacOS/NotKangentic Helper',
          '/Users/dev/Downloads/NotKangentic.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework',
          '/usr/lib/dyld',
        ],
      })
    );
    const decision = correctNativeCrashEvent(nativeEvent(), identity, MACOS_CONTEXT);

    expect(decision.action).toBe('foreign');
  });

  it('keeps a crash from a Kangentic dev run, whose images sit under the checkout\'s own Electron.app', () => {
    // In `npm start` the executable is the checkout's dev Electron, and
    // resolveNativeCrashContext goes up from Contents/MacOS/ to Contents/. It
    // also blanks the executable name, which switches off both relocation
    // fallbacks, so this keeps on the install-root prefix alone.
    const devContext: NativeCrashContext = {
      installRoot: '/Users/dev/code/kangentic/node_modules/electron/dist/Electron.app/Contents',
      appExecutableName: '',
      appVersion: '0.42.0',
      caseInsensitivePaths: false,
      previousRun: null,
      shuttingDown: false,
    };
    const identity = readMinidumpIdentity(
      buildMinidump({
        modules: [
          '/Users/dev/code/kangentic/node_modules/electron/dist/Electron.app/Contents/Frameworks/Electron Helper (Renderer).app/Contents/MacOS/Electron Helper (Renderer)',
          '/Users/dev/code/kangentic/node_modules/electron/dist/Electron.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework',
          '/usr/lib/dyld',
        ],
      })
    );
    const decision = correctNativeCrashEvent(nativeEvent(), identity, devContext);

    expect(decision.action).toBe('keep');
  });

  it('reads a crash as foreign when the executable name is empty, which must match nothing rather than the bare bundle pattern /.app/', () => {
    // The empty-name early return in isOurModule exists so an unpackaged run's
    // blank appExecutableName cannot fall through to the bundle-relocation
    // fallback, which would otherwise degrade to the literal substring
    // '/.app/Contents/Frameworks/Electron Framework.framework/' and match any
    // directory that happens to be named '.app', not just our own bundle.
    // installRoot is unrelated to these modules, so only the relocation
    // fallbacks are in play here.
    const emptyExecutableNameContext: NativeCrashContext = {
      installRoot: '/Applications/Kangentic.app/Contents',
      appExecutableName: '',
      appVersion: '0.42.0',
      caseInsensitivePaths: false,
      previousRun: null,
      shuttingDown: false,
    };
    const identity = readMinidumpIdentity(
      buildMinidump({
        modules: [
          '/Users/dev/other-project/.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework',
          '/usr/lib/dyld',
        ],
      })
    );
    const decision = correctNativeCrashEvent(nativeEvent(), identity, emptyExecutableNameContext);

    expect(decision.action).toBe('foreign');
  });

  it('matches a Windows install path case-insensitively', () => {
    const identity = readMinidumpIdentity(
      buildMinidump({
        modules: [
          'c:\\users\\dev\\appdata\\local\\programs\\kangentic\\kangentic.exe',
          'C:\\WINDOWS\\SYSTEM32\\ntdll.dll',
        ],
      })
    );
    const decision = correctNativeCrashEvent(nativeEvent(), identity, WINDOWS_CONTEXT);

    expect(decision.action).toBe('keep');
  });

  it('keeps a real Linux crash', () => {
    const identity = readMinidumpIdentity(buildMinidump({ modules: LINUX_APP_MODULES }));
    const decision = correctNativeCrashEvent(nativeEvent(), identity, LINUX_CONTEXT);

    expect(decision.action).toBe('keep');
  });

  it('reads an ffprobe crash as foreign on Linux, the platform CI runs the unit tier on', () => {
    const identity = readMinidumpIdentity(buildMinidump({ modules: FFPROBE_MODULES }));
    const decision = correctNativeCrashEvent(nativeEvent(), identity, LINUX_CONTEXT);

    expect(decision.action).toBe('foreign');
  });

  it('does not recognize a long-path-prefixed module as being under the install root', () => {
    // WINDOWS_APP_MODULES carries this same path, but its unprefixed executable
    // entry always matches first, so no existing test exercises this path alone.
    // The '\\?\' prefix defeats the install-root `startsWith`, the basename
    // 'conpty.node' does not match the app executable, and it is not our
    // bundle's Electron Framework, so the module reads as foreign. This pins the
    // CURRENT behavior; it is not a fix.
    const identity = readMinidumpIdentity(
      buildMinidump({
        modules: [
          '\\\\?\\C:\\Users\\dev\\AppData\\Local\\Programs\\Kangentic\\resources\\app.asar.unpacked\\node_modules\\node-pty\\prebuilds\\win32-x64\\conpty.node',
        ],
      })
    );
    const decision = correctNativeCrashEvent(nativeEvent(), identity, WINDOWS_CONTEXT);

    expect(decision.action).toBe('foreign');
    if (decision.action !== 'foreign') return;
    expect(decision.event.tags?.module).toBe('conpty.node');
  });
});

describe('correctNativeCrashEvent: the uploading run is not the crashed run', () => {
  it('reattributes a dump uploaded by a later build to the build that crashed', () => {
    // DESKTOP-M: crashed on 0.38.0 at 14:46, uploaded by 0.39.0 at 15:07.
    const identity = readMinidumpIdentity(
      buildMinidump({
        modules: WINDOWS_APP_MODULES,
        simpleAnnotations: { _productName: 'Kangentic', _version: '0.38.0' },
        timeDateStamp: CRASH_TIME_STAMP,
      })
    );
    // host_memory (DESKTOP-16) is a TOP-LEVEL context, not nested under app -
    // set it directly rather than through nativeEvent()'s overrides param,
    // which replaces `contexts` wholesale instead of merging into it.
    const event = nativeEvent();
    event.contexts = {
      ...event.contexts,
      host_memory: {
        ts: '2026-09-08T15:07:00.000Z',
        platform: 'win32',
        commitLimitBytes: 96_432_717_824,
        commitRemainingBytes: 2_256_896,
        physicalTotalBytes: 34_060_931_072,
        physicalFreeBytes: 5_005_045_760,
        physicalAvailableBytes: null,
      },
      host_memory_census: { census: 'ok', other_same_user_gb: '16-32' },
    };

    const decision = correctNativeCrashEvent(event, identity, WINDOWS_CONTEXT);

    expect(decision.action).toBe('keep');
    if (decision.action !== 'keep') return;
    expect(decision.event.release).toBe('Kangentic@0.38.0');
    expect(decision.event.contexts?.app?.app_version).toBe('0.38.0');
    expect(decision.event.contexts?.app?.app_start_time).toBeUndefined();
    expect(decision.event.contexts?.app?.app_memory).toBeUndefined();
    expect(decision.event.contexts?.app?.free_memory).toBeUndefined();
    // DESKTOP-16: the uploading run's host memory context must be pruned the
    // same way app_memory/free_memory are, since it describes the machine at
    // upload time, not at the crashed run's time.
    expect(decision.event.contexts?.host_memory).toBeUndefined();
    // The low-memory census rides the same persisted scope (Sentry DESKTOP-5P).
    expect(decision.event.contexts?.host_memory_census).toBeUndefined();
    // The fields that describe the machine rather than the run survive.
    expect(decision.event.contexts?.app?.app_arch).toBe('x64');
    expect(decision.event.contexts?.native_crash).toMatchObject({
      crashed_version: '0.38.0',
      uploaded_by_version: '0.39.0',
      main_module: 'Kangentic.exe',
      release_corrected: true,
      scope_corrected: true,
    });
  });

  it('leaves the release alone when the crashed build is the one reporting', () => {
    const identity = readMinidumpIdentity(
      buildMinidump({
        modules: WINDOWS_APP_MODULES,
        simpleAnnotations: { _version: '0.39.0' },
        timeDateStamp: CRASH_TIME_STAMP,
      })
    );
    const hostMemory = {
      ts: '2026-09-08T08:12:00.000Z',
      platform: 'win32',
      commitLimitBytes: 96_432_717_824,
      commitRemainingBytes: 50_000_000_000,
      physicalTotalBytes: 34_060_931_072,
      physicalFreeBytes: 5_005_045_760,
      physicalAvailableBytes: null,
    };
    const event = nativeEvent({
      contexts: { app: { app_version: '0.39.0', app_start_time: '2026-09-08T08:12:26.709Z' } },
    });
    event.contexts = { ...event.contexts, host_memory: { ...hostMemory } };
    const decision = correctNativeCrashEvent(event, identity, WINDOWS_CONTEXT);

    expect(decision.action).toBe('keep');
    if (decision.action !== 'keep') return;
    // The negative companion to the reattribution case above: when the app
    // context does NOT describe the uploader, host_memory must survive
    // untouched - proving the delete is gated on describesTheUploader, not
    // unconditional. Compared against an independent literal, not the
    // mutated event's own object, so this cannot pass by tautology.
    expect(decision.event.contexts?.host_memory).toEqual(hostMemory);
    expect(decision.event.release).toBe('Kangentic@0.39.0');
    expect(decision.event.contexts?.app?.app_start_time).toBe('2026-09-08T08:12:26.709Z');
    expect(decision.event.contexts?.native_crash).toMatchObject({
      release_corrected: false,
      scope_corrected: false,
    });
  });

  it('corrects the app context on a version mismatch alone, when the start time is not after the crash', () => {
    // describesTheUploader is startedAfterCrash(...) OR a version mismatch.
    // Every other test in this file satisfies both disjuncts at once, so this
    // isolates the version-mismatch half: the app started well before the
    // crash, which keeps startedAfterCrash false, yet the version still
    // differs from what the dump says crashed.
    const identity = readMinidumpIdentity(
      buildMinidump({
        modules: WINDOWS_APP_MODULES,
        simpleAnnotations: { _version: '0.38.0' },
        timeDateStamp: CRASH_TIME_STAMP,
      })
    );
    const decision = correctNativeCrashEvent(
      nativeEvent({
        contexts: {
          app: { app_version: '0.39.0', app_start_time: '2026-09-08T08:12:26.709Z' },
        },
      }),
      identity,
      WINDOWS_CONTEXT
    );

    expect(decision.action).toBe('keep');
    if (decision.action !== 'keep') return;
    expect(decision.event.contexts?.app?.app_version).toBe('0.38.0');
    expect(decision.event.contexts?.app?.app_start_time).toBeUndefined();
    expect(decision.event.contexts?.native_crash).toMatchObject({ scope_corrected: true });
  });

  it('does not treat a start time inside the crash second as after the crash', () => {
    // The header's time_date_stamp truncates to whole seconds, so a start time
    // a few hundred milliseconds after the crash must not read as "after". The
    // app_version here equals the dump's _version so the version disjunct
    // cannot also fire and mask the boundary.
    const identity = readMinidumpIdentity(
      buildMinidump({
        modules: WINDOWS_APP_MODULES,
        simpleAnnotations: { _version: '0.38.0' },
        timeDateStamp: CRASH_TIME_STAMP,
      })
    );
    const decision = correctNativeCrashEvent(
      nativeEvent({
        contexts: {
          app: { app_version: '0.38.0', app_start_time: '2026-09-08T14:46:43.400Z' },
        },
      }),
      identity,
      WINDOWS_CONTEXT
    );

    expect(decision.action).toBe('keep');
    if (decision.action !== 'keep') return;
    expect(decision.event.contexts?.app?.app_start_time).toBe('2026-09-08T14:46:43.400Z');
    expect(decision.event.contexts?.native_crash).toMatchObject({ scope_corrected: false });
  });

  it('keeps whatever prefix the release name already uses', () => {
    const identity = readMinidumpIdentity(
      buildMinidump({ modules: WINDOWS_APP_MODULES, simpleAnnotations: { _version: '0.38.0' } })
    );
    const decision = correctNativeCrashEvent(
      nativeEvent({ release: 'kangentic-desktop@0.39.0' }),
      identity,
      WINDOWS_CONTEXT
    );

    expect(decision.action).toBe('keep');
    if (decision.action !== 'keep') return;
    expect(decision.event.release).toBe('kangentic-desktop@0.38.0');
  });

  it('leaves a release with no version separator alone rather than inventing a name', () => {
    const identity = readMinidumpIdentity(
      buildMinidump({ modules: WINDOWS_APP_MODULES, simpleAnnotations: { _version: '0.38.0' } })
    );
    const decision = correctNativeCrashEvent(
      nativeEvent({ release: '9f3a1c2' }),
      identity,
      WINDOWS_CONTEXT
    );

    expect(decision.action).toBe('keep');
    if (decision.action !== 'keep') return;
    // A bare '0.38.0' would file the event under a release no build published.
    expect(decision.event.release).toBe('9f3a1c2');
    expect(decision.event.contexts?.native_crash).toMatchObject({
      crashed_version: '0.38.0',
      release_corrected: false,
    });
  });

  it('leaves a crash the running session watched happen entirely alone', () => {
    // A `render-process-gone` or `child-process-gone` event is built fresh in the
    // session that crashed, never from a stored previous-run scope, so its
    // breadcrumbs and app context are the crashed session's and correcting them
    // would delete a good trail. Those are the two paths that stamp exit.reason.
    const identity = readMinidumpIdentity(
      buildMinidump({
        modules: MACOS_APP_MODULES,
        simpleAnnotations: { _version: '0.38.0' },
        timeDateStamp: CRASH_TIME_STAMP,
      })
    );
    const decision = correctNativeCrashEvent(
      nativeEvent({
        tags: { 'event.environment': 'native', 'event.process': 'renderer', 'exit.reason': 'crashed' },
      }),
      identity,
      MACOS_CONTEXT
    );

    expect(decision.action).toBe('keep');
    if (decision.action !== 'keep') return;
    expect(decision.event.breadcrumbs).toHaveLength(2);
    expect(decision.event.release).toBe('Kangentic@0.39.0');
    expect(decision.event.contexts?.app?.app_start_time).toBe('2026-09-08T15:07:52.573Z');
    expect(decision.event.contexts?.native_crash).toMatchObject({
      found_at_startup: false,
      release_corrected: false,
      scope_corrected: false,
    });
  });

  it('still checks ownership on a live crash event, which can pick up a stray foreign dump', () => {
    const identity = readMinidumpIdentity(buildMinidump({ modules: FFPROBE_MODULES }));
    const decision = correctNativeCrashEvent(
      nativeEvent({
        tags: { 'event.environment': 'native', 'event.process': 'renderer', 'exit.reason': 'crashed' },
      }),
      identity,
      MACOS_CONTEXT
    );

    expect(decision.action).toBe('foreign');
  });

  it('drops the breadcrumbs on every kept startup-found event, corrected or not', () => {
    const identity = readMinidumpIdentity(
      buildMinidump({
        modules: MACOS_APP_MODULES,
        simpleAnnotations: { _version: '0.39.0' },
        timeDateStamp: CRASH_TIME_STAMP,
      })
    );
    const decision = correctNativeCrashEvent(
      nativeEvent({
        contexts: { app: { app_version: '0.39.0', app_start_time: '2026-09-08T08:12:26.709Z' } },
      }),
      identity,
      MACOS_CONTEXT
    );

    expect(decision.action).toBe('keep');
    if (decision.action !== 'keep') return;
    // The SDK merges the CURRENT scope's crumbs on top of the stored previous
    // run's, so the two runs cannot be told apart after the fact.
    expect(decision.event.breadcrumbs).toBeUndefined();
  });
});

/**
 * DESKTOP-W: a startup-found dump keeps no breadcrumbs, so the event alone
 * cannot say whether the browser aborted at quit (the 00:30 event, inside the
 * PTY drain) or mid-run, which is the case gpu-health.ts's next-boot recovery
 * exists for. The previous run's record (run-uptime.ts) can, when the dump
 * falls inside that run.
 */
describe('correctNativeCrashEvent: whether the crashed run had begun quitting', () => {
  function linuxDumpIdentity() {
    return readMinidumpIdentity(
      buildMinidump({
        modules: LINUX_APP_MODULES,
        simpleAnnotations: { _version: '0.57.0' },
        timeDateStamp: CRASH_TIME_STAMP,
      })
    );
  }

  function nativeCrashContextOf(
    previousRun: NativeCrashContext['previousRun'],
    shuttingDown = false
  ): Record<string, unknown> | undefined {
    const decision = correctNativeCrashEvent(nativeEvent(), linuxDumpIdentity(), {
      ...LINUX_CONTEXT,
      previousRun,
      shuttingDown,
    });
    expect(decision.action).toBe('keep');
    return decision.event.contexts?.native_crash;
  }

  it('marks a dump from a run that recorded a clean exit before it crashed', () => {
    // The clean record's `at` is when performShutdown began, 3 s before the crash.
    const nativeCrash = nativeCrashContextOf({
      exit: 'clean',
      uptimeSeconds: 600,
      lastAliveAt: '2026-09-08T14:46:40.000Z',
    });
    expect(nativeCrash?.quit_begun).toBe(true);
    expect(nativeCrash?.previous_run_exit).toBe('clean');
  });

  it.each(['update', 'os', 'user'] as const)('names what began the quit the run crashed in: %s', (quitBy) => {
    const clean = nativeCrashContextOf({ exit: 'clean', uptimeSeconds: 600, lastAliveAt: '2026-09-08T14:46:40.000Z', quitBy });
    expect(clean).toMatchObject({ quit_begun: true, quit_by: quitBy });
    const failsafe = nativeCrashContextOf({ exit: 'failsafe', uptimeSeconds: 600, lastAliveAt: '2026-09-08T14:46:45.000Z', quitBy });
    expect(failsafe).toMatchObject({ quit_begun: true, quit_by: quitBy });
  });

  it.each([
    { label: 'a record from an older build', previousRun: { exit: 'clean' as const, uptimeSeconds: 600, lastAliveAt: '2026-09-08T14:46:40.000Z' }, quitBegun: true },
    { label: 'a crash before the quit began', previousRun: { exit: 'clean' as const, uptimeSeconds: 3600, lastAliveAt: '2026-09-08T14:50:00.000Z', quitBy: 'os' as const }, quitBegun: false },
    { label: 'a crash the failsafe record cannot place', previousRun: { exit: 'failsafe' as const, uptimeSeconds: 600, lastAliveAt: '2026-09-08T14:46:50.000Z', quitBy: 'os' as const }, quitBegun: undefined },
  ])('names no cause for $label', ({ previousRun, quitBegun }) => {
    const nativeCrash = nativeCrashContextOf(previousRun);
    expect(nativeCrash).not.toHaveProperty('quit_by');
    expect(nativeCrash?.quit_begun).toBe(quitBegun);
  });

  it('marks a crash inside the second the quit began, which the dump stamp truncates', () => {
    const nativeCrash = nativeCrashContextOf({
      exit: 'clean',
      uptimeSeconds: 600,
      lastAliveAt: '2026-09-08T14:46:43.600Z',
    });
    expect(nativeCrash?.quit_begun).toBe(true);
  });

  it('does not mark a dump from a run that ended abrupt', () => {
    const nativeCrash = nativeCrashContextOf({
      exit: 'abrupt',
      uptimeSeconds: 1200,
      lastAliveAt: '2026-09-08T14:46:00.000Z',
    });
    expect(nativeCrash?.quit_begun).toBe(false);
    expect(nativeCrash?.previous_run_exit).toBe('abrupt');
  });

  it('does not mark a dump written well before a clean run began quitting', () => {
    const nativeCrash = nativeCrashContextOf({
      exit: 'clean',
      uptimeSeconds: 3600,
      lastAliveAt: '2026-09-08T14:50:00.000Z',
    });
    expect(nativeCrash?.quit_begun).toBe(false);
  });

  it('says nothing about a dump older than the previous run, which that record does not describe', () => {
    // A dump left over from an earlier run (a failed upload, the SDK's budget).
    // A clean quit of the run after it says nothing about when it crashed.
    const nativeCrash = nativeCrashContextOf({
      exit: 'clean',
      uptimeSeconds: 300,
      lastAliveAt: '2026-09-08T15:30:00.000Z',
    });
    expect(nativeCrash).toBeDefined();
    expect(nativeCrash).not.toHaveProperty('quit_begun');
    expect(nativeCrash).not.toHaveProperty('previous_run_exit');
  });

  // A `failsafe` record's `at` is when the failsafe fired, HARD_SHUTDOWN_DEADLINE_MS (6 s) after
  // the quit began at the earliest. The crash here is 14:46:43.
  it.each([
    { label: 'between the quit\'s start and the failsafe', lastAliveAt: '2026-09-08T14:46:45.000Z' },
    { label: 'after the failsafe, in its teardown', lastAliveAt: '2026-09-08T14:46:42.700Z' },
    { label: 'in the second the quit began, which the dump stamp truncates', lastAliveAt: '2026-09-08T14:46:49.600Z' },
  ])('marks a dump from a failsafe quit $label', ({ lastAliveAt }) => {
    const nativeCrash = nativeCrashContextOf({ exit: 'failsafe', uptimeSeconds: 600, lastAliveAt });
    expect(nativeCrash?.quit_begun).toBe(true);
    expect(nativeCrash?.previous_run_exit).toBe('failsafe');
  });

  // Neither side of the window can say `false`. Before it, the failsafe may simply have fired
  // late, so the quit may already have begun. Past it, the dump may be a relaunch that died
  // before it wrote its own record and read this one.
  it.each([
    { label: 'a crash before the quit could have begun', lastAliveAt: '2026-09-08T14:46:50.000Z' },
    { label: 'a crash two seconds past the failsafe', lastAliveAt: '2026-09-08T14:46:41.000Z' },
  ])('names a failsafe exit but leaves quitting unset for $label', ({ lastAliveAt }) => {
    const nativeCrash = nativeCrashContextOf({ exit: 'failsafe', uptimeSeconds: 600, lastAliveAt });
    expect(nativeCrash).not.toHaveProperty('quit_begun');
    expect(nativeCrash?.previous_run_exit).toBe('failsafe');
  });

  it('says nothing with no previous run record, or one written before `at` existed', () => {
    expect(nativeCrashContextOf(null)).not.toHaveProperty('quit_begun');
    expect(
      nativeCrashContextOf({ exit: 'clean', uptimeSeconds: 600, lastAliveAt: null })
    ).not.toHaveProperty('quit_begun');
  });

  it('says nothing when the previous run record has an unparseable lastAliveAt', () => {
    const nativeCrash = nativeCrashContextOf({
      exit: 'clean',
      uptimeSeconds: 600,
      lastAliveAt: 'not-a-date',
    });
    expect(nativeCrash).toBeDefined();
    expect(nativeCrash).not.toHaveProperty('quit_begun');
    expect(nativeCrash).not.toHaveProperty('previous_run_exit');
  });

  it('says nothing when the dump carries no crash time', () => {
    const identity = readMinidumpIdentity(
      buildMinidump({
        modules: LINUX_APP_MODULES,
        simpleAnnotations: { _version: '0.57.0' },
        timeDateStamp: 0,
      })
    );
    expect(identity.ok && identity.crashTime).toBeFalsy();
    const decision = correctNativeCrashEvent(nativeEvent(), identity, {
      ...LINUX_CONTEXT,
      previousRun: { exit: 'abrupt', uptimeSeconds: 600, lastAliveAt: '2026-09-08T14:46:50.000Z' },
      shuttingDown: false,
    });
    expect(decision.action).toBe('keep');
    const nativeCrash = decision.event.contexts?.native_crash;
    expect(nativeCrash).toBeDefined();
    expect(nativeCrash).not.toHaveProperty('quit_begun');
    expect(nativeCrash).not.toHaveProperty('previous_run_exit');
  });

  it('still judges a dump 1.5 s before the computed run start, and not one 2.5 s before it', () => {
    // Crash is at 14:46:43.000. A run start of 14:46:44.500 is 1.5 s after the
    // crash, inside the 2 s slack. 14:46:45.500 is 2.5 s after it, outside.
    const insideSlack = nativeCrashContextOf({
      exit: 'clean',
      uptimeSeconds: 600,
      lastAliveAt: '2026-09-08T14:56:44.500Z',
    });
    expect(insideSlack?.previous_run_exit).toBe('clean');
    expect(insideSlack).toHaveProperty('quit_begun');

    const outsideSlack = nativeCrashContextOf({
      exit: 'clean',
      uptimeSeconds: 600,
      lastAliveAt: '2026-09-08T14:56:45.500Z',
    });
    expect(outsideSlack).toBeDefined();
    expect(outsideSlack).not.toHaveProperty('quit_begun');
    expect(outsideSlack).not.toHaveProperty('previous_run_exit');
  });

  it('counts a clean quit as begun when its second is the crash second, and not the next second', () => {
    const sameSecond = nativeCrashContextOf({
      exit: 'clean',
      uptimeSeconds: 600,
      lastAliveAt: '2026-09-08T14:46:43.999Z',
    });
    expect(sameSecond?.quit_begun).toBe(true);

    const nextSecond = nativeCrashContextOf({
      exit: 'clean',
      uptimeSeconds: 600,
      lastAliveAt: '2026-09-08T14:46:44.000Z',
    });
    expect(nextSecond?.quit_begun).toBe(false);
  });

  it('reads a live crash event from the running session, never from the previous run', () => {
    const liveEvent = () =>
      nativeEvent({
        tags: { 'event.environment': 'native', 'event.process': 'GPU', 'exit.reason': 'crashed' },
      });
    const previousRun = { exit: 'abrupt' as const, uptimeSeconds: 1200, lastAliveAt: '2026-09-08T14:46:00.000Z' };

    const quitting = correctNativeCrashEvent(liveEvent(), linuxDumpIdentity(), {
      ...LINUX_CONTEXT,
      previousRun,
      shuttingDown: true,
    });
    expect(quitting.event.contexts?.native_crash?.quit_begun).toBe(true);
    expect(quitting.event.contexts?.native_crash).not.toHaveProperty('previous_run_exit');

    const running = correctNativeCrashEvent(liveEvent(), linuxDumpIdentity(), {
      ...LINUX_CONTEXT,
      previousRun,
      shuttingDown: false,
    });
    expect(running.event.contexts?.native_crash?.quit_begun).toBe(false);
  });
});

/**
 * DESKTOP-W: a quit-time fatal groups apart from the same stack mid-run, so a
 * mid-run recurrence (the one that kills a working app) does not hide among
 * quit-time dumps. Only a definite `quit_begun: true` splits it; the level stays.
 */
describe('correctNativeCrashEvent: a crash while quitting groups apart', () => {
  const linuxDumpIdentity = () =>
    readMinidumpIdentity(
      buildMinidump({ modules: LINUX_APP_MODULES, simpleAnnotations: { _version: '0.57.0' }, timeDateStamp: CRASH_TIME_STAMP })
    );

  function decide(previousRun: NativeCrashContext['previousRun'], shuttingDown = false, event = nativeEvent()) {
    const decision = correctNativeCrashEvent(event, linuxDumpIdentity(), { ...LINUX_CONTEXT, previousRun, shuttingDown });
    expect(decision.action).toBe('keep');
    return decision.event;
  }

  const liveEvent = () =>
    nativeEvent({ tags: { 'event.environment': 'native', 'event.process': 'GPU', 'exit.reason': 'crashed' } });

  it('fingerprints a startup-found dump from a run that had begun a clean quit, and keeps it fatal', () => {
    const event = decide({ exit: 'clean', uptimeSeconds: 600, lastAliveAt: '2026-09-08T14:46:40.000Z' });
    expect(event.contexts?.native_crash?.quit_begun).toBe(true);
    expect(event.fingerprint).toEqual(['{{ default }}', 'quit-begun']);
    expect(event.fingerprint).toEqual(QUIT_BEGUN_CRASH_FINGERPRINT);
    expect(event.level).toBe('fatal');
  });

  // DESKTOP-W on 0.71.0: a Linux GPU fatal found at startup in a run that ended `failsafe`. With
  // no `quit_begun` it took no fingerprint and was filed as a mid-run recurrence. Red-green: the
  // failsafe branch used to leave quitting unset whatever the crash time.
  it('fingerprints a startup-found dump inside a quit the failsafe ended, and keeps it fatal', () => {
    const event = decide({ exit: 'failsafe', uptimeSeconds: 600, lastAliveAt: '2026-09-08T14:46:45.000Z' });
    expect(event.contexts?.native_crash?.quit_begun).toBe(true);
    expect(event.contexts?.native_crash?.previous_run_exit).toBe('failsafe');
    expect(event.fingerprint).toEqual(QUIT_BEGUN_CRASH_FINGERPRINT);
    expect(event.level).toBe('fatal');
  });

  it('fingerprints a live crash in a session that is shutting down', () => {
    const event = decide(null, true, liveEvent());
    expect(event.contexts?.native_crash?.quit_begun).toBe(true);
    expect(event.fingerprint).toEqual(QUIT_BEGUN_CRASH_FINGERPRINT);
    expect(event.level).toBe('fatal');
  });

  // The ownership split runs first: a crash of someone else's process is a foreign
  // warning whatever our run was doing, so quitting must not overwrite its fingerprint.
  it.each([
    {
      label: 'a live foreign crash in a session that is shutting down',
      previousRun: null,
      shuttingDown: true,
      event: () => liveEvent(),
    },
    {
      label: 'a startup-found foreign dump from a run that had begun a clean quit',
      previousRun: { exit: 'clean', uptimeSeconds: 600, lastAliveAt: '2026-09-08T14:46:40.000Z' },
      shuttingDown: false,
      event: () => nativeEvent(),
    },
  ] as const)('keeps the foreign fingerprint for $label', ({ previousRun, shuttingDown, event }) => {
    const foreignIdentity = readMinidumpIdentity(
      buildMinidump({ modules: FFPROBE_MODULES, simpleAnnotations: { _version: '0.57.0' }, timeDateStamp: CRASH_TIME_STAMP })
    );
    const decision = correctNativeCrashEvent(event(), foreignIdentity, { ...LINUX_CONTEXT, previousRun, shuttingDown });
    expect(decision.action).toBe('foreign');
    expect(decision.event.fingerprint).toEqual(FOREIGN_CRASH_FINGERPRINT);
    expect(decision.event.fingerprint).not.toContain('quit-begun');
  });

  // A live event decides from the shutdown flag alone, so the mid-run case is the
  // live event with the flag down. Every other case is a startup-found dump, judged
  // by the run record.
  it.each([
    { label: 'a live crash mid-run', previousRun: null, live: true },
    { label: 'an abrupt run', previousRun: { exit: 'abrupt', uptimeSeconds: 1200, lastAliveAt: '2026-09-08T14:46:00.000Z' }, live: false },
    { label: 'a crash before a failsafe quit could have begun', previousRun: { exit: 'failsafe', uptimeSeconds: 600, lastAliveAt: '2026-09-08T14:46:50.000Z' }, live: false },
    { label: 'a crash two seconds past a failsafe record', previousRun: { exit: 'failsafe', uptimeSeconds: 600, lastAliveAt: '2026-09-08T14:46:41.000Z' }, live: false },
    { label: 'a crash before a clean quit began', previousRun: { exit: 'clean', uptimeSeconds: 3600, lastAliveAt: '2026-09-08T14:50:00.000Z' }, live: false },
    { label: 'a dump older than the recorded run', previousRun: { exit: 'clean', uptimeSeconds: 300, lastAliveAt: '2026-09-08T15:30:00.000Z' }, live: false },
    { label: 'no run record', previousRun: null, live: false },
    { label: 'an unparseable record time', previousRun: { exit: 'clean', uptimeSeconds: 600, lastAliveAt: 'not-a-date' }, live: false },
  ] as const)('sets no fingerprint for $label', ({ previousRun, live }) => {
    const event = live ? decide(previousRun, false, liveEvent()) : decide(previousRun);
    expect(event.contexts?.native_crash?.quit_begun).not.toBe(true);
    expect(event.fingerprint).toBeUndefined();
    expect(event.level).toBe('fatal');
  });
});

describe('restoreOwnRendererProcessTag', () => {
  interface LiveRendererCrashShape {
    environment: string;
    processTag: string;
    /** Left out of `contexts.electron` altogether when undefined. */
    processType: string | undefined;
  }

  /**
   * The event the SDK's live `render-process-gone` path builds for a crash of one of OUR OWN
   * windows once `getRendererName` is set: its fallback for an unnamed renderer is 'unknown',
   * and the dump's `process_type` annotation arrives in `contexts.electron` under `crashpad.`.
   * Built here rather than through nativeEvent()'s overrides, which replace `contexts` wholesale.
   * Every negative case below changes exactly ONE field of this, so each one can only stay
   * unrestored for the reason it names.
   */
  function liveRendererCrash(shape: Partial<LiveRendererCrashShape> = {}): ErrorEvent {
    const { environment, processTag, processType } = {
      environment: 'native',
      processTag: 'unknown',
      processType: 'renderer',
      ...shape,
    };
    return {
      level: 'fatal',
      platform: 'native',
      tags: { 'event.environment': environment, 'event.process': processTag, 'exit.reason': 'crashed' },
      contexts: {
        electron: {
          details: { reason: 'crashed', exitCode: 1 },
          ...(processType === undefined ? {} : { 'crashpad.process_type': processType }),
        },
      },
    } as ErrorEvent;
  }

  it('tags a native crash of our own window renderer again, when the SDK left it unknown but the dump says renderer', () => {
    const event = liveRendererCrash();

    restoreOwnRendererProcessTag(event);

    expect(event.tags?.['event.process']).toBe('renderer');
    // Only the one tag moves.
    expect(event.tags?.['event.environment']).toBe('native');
    expect(event.tags?.['exit.reason']).toBe('crashed');
    expect(event.contexts?.electron?.['crashpad.process_type']).toBe('renderer');
  });

  it('reads the annotation the way the SDK does, with a trailing -process stripped', () => {
    const event = liveRendererCrash({ processType: 'renderer-process' });

    restoreOwnRendererProcessTag(event);

    expect(event.tags?.['event.process']).toBe('renderer');
  });

  it('leaves the tag unknown when the dump has no process_type, which is DESKTOP-E where the SDK could not read the annotations', () => {
    const event = liveRendererCrash({ processType: undefined });

    restoreOwnRendererProcessTag(event);

    expect(event.tags?.['event.process']).toBe('unknown');
  });

  it('leaves the tag unknown when the dump says the crash was the GPU process', () => {
    const event = liveRendererCrash({ processType: 'gpu-process' });

    restoreOwnRendererProcessTag(event);

    expect(event.tags?.['event.process']).toBe('unknown');
  });

  it('leaves a process_type that is not text alone', () => {
    const event = liveRendererCrash();
    event.contexts = { electron: { 'crashpad.process_type': { renderer: true } } };

    expect(() => restoreOwnRendererProcessTag(event)).not.toThrow();
    expect(event.tags?.['event.process']).toBe('unknown');
  });

  it('leaves an event that is not a native crash alone, whatever its process_type says', () => {
    const event = liveRendererCrash({ environment: 'javascript' });

    restoreOwnRendererProcessTag(event);

    expect(event.tags?.['event.process']).toBe('unknown');
  });

  it('leaves a Browser pane page crash named browser-guest, which must never read as our own window', () => {
    const event = liveRendererCrash({ processTag: 'browser-guest' });

    restoreOwnRendererProcessTag(event);

    expect(event.tags?.['event.process']).toBe('browser-guest');
  });

  it('leaves a tag that is already renderer as it is', () => {
    const event = liveRendererCrash({ processTag: 'renderer' });

    restoreOwnRendererProcessTag(event);

    expect(event.tags?.['event.process']).toBe('renderer');
  });

  it('does not throw on an event with no tags, no contexts, or no electron context', () => {
    const withoutTags = { level: 'fatal', platform: 'native' } as ErrorEvent;
    const withoutContexts = {
      level: 'fatal',
      platform: 'native',
      tags: { 'event.environment': 'native', 'event.process': 'unknown' },
    } as ErrorEvent;
    const withoutElectronContext = {
      level: 'fatal',
      platform: 'native',
      tags: { 'event.environment': 'native', 'event.process': 'unknown' },
      contexts: { app: { app_name: 'Kangentic' } },
    } as ErrorEvent;

    expect(() => restoreOwnRendererProcessTag(withoutTags)).not.toThrow();
    expect(() => restoreOwnRendererProcessTag(withoutContexts)).not.toThrow();
    expect(() => restoreOwnRendererProcessTag(withoutElectronContext)).not.toThrow();

    expect(withoutTags.tags).toBeUndefined();
    expect(withoutContexts.tags?.['event.process']).toBe('unknown');
    expect(withoutElectronContext.tags?.['event.process']).toBe('unknown');
  });
});
