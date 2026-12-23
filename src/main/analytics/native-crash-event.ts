import type { ErrorEvent } from '@sentry/electron/main';
import { moduleBasename, reportableModuleName } from './reportable-module-name';
import { ARTIFACT_VIEWER_RENDERER_NAME, BROWSER_GUEST_RENDERER_NAME } from './renderer-classification';
import type { PreviousRun, RunExit } from './run-uptime';
import type { QuitBy } from '../quit-cause';
import { HARD_SHUTDOWN_DEADLINE_MS } from '../shutdown-deadline';

/**
 * Reads the two facts a native crash event needs but cannot carry, straight out
 * of the minidump the Sentry SDK attaches to it.
 *
 * WHY THIS EXISTS. `@sentry/electron` uploads every minidump Crashpad wrote into
 * our database, and Sentry's server derives the stack, the loaded-image list and
 * the `crashpad` context from that file AFTER upload. At `beforeSend` time the
 * event has none of them: no stack, no images, no crashed-build version. Two
 * defects follow.
 *
 * 1. On macOS a task's mach exception ports are inherited across exec, so a
 *    process spawned from a Kangentic PTY writes ITS crashes into our database
 *    and we report them as ours. DESKTOP-K is Homebrew ffmpeg's `ffprobe`
 *    failing to start; DESKTOP-N is a Puppeteer `chrome-headless-shell`;
 *    DESKTOP-Q is `/usr/local/share/dotnet/dotnet`. None loaded a single
 *    Kangentic image. DESKTOP-1D is another project's dev Electron Helper,
 *    whose Electron images all sat under that project's own
 *    `node_modules/electron/dist/Electron.app`. The packaged app now clears
 *    those ports in node-pty's spawn-helper before exec
 *    (build/spawn-helper/spawn-helper.c), for PTY children and for the shell
 *    launches that go through pty/spawn/shell-launch.ts, so this check is the
 *    backstop for older builds, for an unpackaged run with error reporting
 *    switched on (`npm start` keeps node-pty's stock helper), and for anything
 *    else started outside those paths. On Windows the leak is an environment
 *    variable instead: the browser process puts its handler's pipe name in
 *    `CHROME_CRASHPAD_PIPE_NAME`, and an Electron program a terminal started
 *    (Code.exe, on 0.45.0) registered with our handler through it. Every child
 *    env now drops it (shared/child-env.ts). Such a crash is still a Kangentic
 *    defect, since it is our handler that leaked, so it becomes one grouped
 *    Sentry warning rather than a fatal, and its dump never uploads.
 * 2. A dump uploaded after an upgrade wears the UPLOADING build's release tag and
 *    scope. DESKTOP-M crashed on 0.38.0 and is filed under 0.39.0, with
 *    breadcrumbs from a launch 21 minutes after the crash.
 *
 * WHY NOT THE SDK'S OWN ANNOTATIONS. The SDK parses only Crashpad's per-module
 * annotation OBJECTS, and on macOS those come back empty for real crashes too:
 * DESKTOP-E is a genuine Kangentic crash that still tags `event.process:
 * unknown`. Filtering on that tag would delete real crashes. The crashed build's
 * version lives somewhere else again, in the process-level simple-annotation
 * dictionary the SDK never reads.
 *
 * So both answers come from the dump bytes. The layout below was verified field
 * by field against real Electron Crashpad dumps; `ModuleNameRva` in particular
 * sits at module offset 20, and offset 24 is the `VS_FIXEDFILEINFO` signature
 * (`0xFEEF04BD`), which a reader that guesses 24 will happily treat as an RVA
 * and turn every module name into an empty string with no error.
 *
 * Everything here fails OPEN. A parse this module does not fully trust returns
 * `ok: false`, and the caller then keeps the event untouched: a foreign crash
 * that slips through is noise, while a real crash a parser bug misread as
 * foreign loses its dump, and with it the stack.
 */

const MINIDUMP_SIGNATURE = 'MDMP';

/**
 * The SDK refuses to parse anything under 10 KB as a truncated upload, and real
 * dumps run to tens of megabytes. Keeping the same floor means this reader never
 * disagrees with the loader about what is a dump.
 */
const MINIMUM_MINIDUMP_BYTES = 10000;

const HEADER_STREAM_COUNT_OFFSET = 8;
const HEADER_STREAM_DIRECTORY_RVA_OFFSET = 12;
const HEADER_TIME_DATE_STAMP_OFFSET = 20;
const DIRECTORY_ENTRY_SIZE = 12;

const MODULE_LIST_STREAM_TYPE = 4;
const CRASHPAD_INFO_STREAM_TYPE = 1129316353;

/**
 * `MINIDUMP_MODULE` is 108 bytes on disk for both 32-bit and 64-bit dumps
 * (`BaseOfImage` is a u64 either way). Never derive this from a struct size: the
 * embedded u64 tail-pads the C struct to 112 under some ABIs, which is the
 * classic way to walk a module list off alignment and read plausible garbage.
 */
const MODULE_RECORD_SIZE = 108;
const MODULE_NAME_RVA_OFFSET = 20;

/**
 * `MINIDUMP_CRASHPAD_INFO`: version u32, report_id GUID, client_id GUID, then
 * `simple_annotations` and `module_list`. The SDK pins `module_list` at 44,
 * which is only consistent with `simple_annotations` at 36.
 */
const CRASHPAD_SIMPLE_ANNOTATIONS_OFFSET = 36;

/**
 * Gate on the two location descriptors being present, never on an exact size:
 * current Crashpad appends `reserved` and `address_mask`, so real dumps report
 * 64 where the original struct was 52.
 */
const MINIMUM_CRASHPAD_INFO_BYTES = 44;

const ANNOTATION_ENTRY_SIZE = 8;

/**
 * A stream list may be right-justified with four bytes of padding between the
 * count and the array. rust-minidump tolerates exactly that and nothing else, so
 * any other leftover means the stride is wrong and the walk must abort.
 */
const STREAM_LIST_PADDING_BYTES = 4;

const MAX_STREAM_COUNT = 512;
/**
 * A real Electron module list runs to a few hundred entries (144 and 103 in the
 * dumps this was checked against), so the SDK's 1000 is too tight here: it
 * bounds crashpad module LINKS, where the real value is 1.
 */
const MAX_MODULE_COUNT = 4096;
const MAX_ANNOTATION_COUNT = 1000;
const MAX_STRING_LENGTH = 1024 * 100;

/** Crashpad's key for the app version, set by Electron's crashReporter. */
const CRASHED_VERSION_ANNOTATION = '_version';

/**
 * Where the macOS framework sits inside an app bundle. Every Electron app loads
 * it, so on its own it identifies nobody (DESKTOP-1D). It is ours only under
 * our own `<name>.app/`.
 */
const ELECTRON_FRAMEWORK_IN_BUNDLE = '/Contents/Frameworks/Electron Framework.framework/';

/**
 * The header's `time_date_stamp` has one-second resolution and truncates down,
 * so a start time inside the crash's own second must not read as "after".
 */
const CRASH_TIME_RESOLUTION_MS = 1000;

const utf16Decoder = new TextDecoder('utf-16le');
const utf8Decoder = new TextDecoder('utf-8');

interface LocationDescriptor {
  dataSize: number;
  rva: number;
}

export type MinidumpIdentity =
  | {
      ok: true;
      /** Every loaded image path the dump records, in module-list order. */
      moduleNames: string[];
      /** The crashed process's own executable, which the module list leads with. */
      mainModule: string | undefined;
      /** Crashpad's process-level simple annotations (`_version`, `_productName`, ...). */
      annotations: Record<string, string>;
      /** When Crashpad wrote the dump. */
      crashTime: Date | undefined;
    }
  | { ok: false; reason: string };

export interface NativeCrashContext {
  /** The directory every image of a healthy install sits under. */
  installRoot: string;
  /**
   * The app executable's file name, with extension. Empty switches off both
   * relocation fallbacks in isOurModule, which is what an unpackaged run passes.
   */
  appExecutableName: string;
  /** The version of the build doing the uploading, which is not the crashed one. */
  appVersion: string;
  /** Whether module paths compare case-insensitively, which is Windows only. */
  caseInsensitivePaths: boolean;
  /**
   * How the run before this one ended (run-uptime.ts), read before this run
   * wrote its own record. A dump found at startup inside that run is judged
   * against it. Null on a first run or an unreadable record.
   */
  previousRun: PreviousRun | null;
  /** Whether THIS run has begun quitting, which a live crash event describes. */
  shuttingDown: boolean;
}

/**
 * `foreign` carries the event already rewritten into the grouped warning. The
 * caller must still keep that event's minidump from uploading: the dump holds
 * another program's memory, and only the caller can reach the attachment.
 */
export type NativeCrashDecision =
  | { action: 'foreign'; event: ErrorEvent }
  | { action: 'keep'; event: ErrorEvent };

/** The title of the one Sentry issue every foreign crash groups into. */
export const FOREIGN_CRASH_MESSAGE = "Foreign process crash reached Kangentic's crash database";

/** Fixed, so every foreign crash lands in that one issue whatever program it was. */
export const FOREIGN_CRASH_FINGERPRINT = ['foreign-process-crash'];

/**
 * The fingerprint of a crash of ours in a run that had begun quitting. `{{ default }}`
 * keeps Sentry's own stack grouping, and the second entry splits it from the same
 * stack mid-run.
 *
 * DESKTOP-W's `LOG(FATAL)` reaches us two ways. Mid-run it kills a working app (the
 * Ubuntu, NixOS and CachyOS events in docs/platforms/gpu-failures.md). At a Linux
 * quit the GPU's zygote can be gone first, every relaunch fails and the same fatal
 * fires while the app is already closing. Every 0.58.0 and 0.62.0 event read
 * `quit_begun: true`, so a mid-run recurrence would hide among them.
 *
 * Only the grouping changes. A quit-time crash in our own code is still a defect
 * (DESKTOP-C, node-pty's exit callback after `node::Stop()`), so its level, its
 * stack and its dump all stay. The foreign-crash warning's fixed fingerprint is the
 * precedent for deciding grouping here rather than on Sentry.
 */
export const QUIT_BEGUN_CRASH_FINGERPRINT = ['{{ default }}', 'quit-begun'];

/** The prefix the SDK gives the dump's own Crashpad annotation objects in `contexts.electron`. */
const CRASHPAD_ANNOTATION_KEY_PREFIX = 'crashpad.';

/** The title of the issue a Browser pane page's crash groups into. */
export const BROWSER_GUEST_CRASH_MESSAGE = 'A Browser pane page crashed';

/** Grouped by exit reason only, so an out-of-memory and a crash stay two issues and no page splits them. */
export const BROWSER_GUEST_CRASH_FINGERPRINT_PREFIX = 'browser-guest-crash';

/** The same for the Artifacts viewer, whose page is ours and whose content is not. */
export const ARTIFACT_VIEWER_CRASH_MESSAGE = 'An artifact viewer page crashed';
export const ARTIFACT_VIEWER_CRASH_FINGERPRINT_PREFIX = 'artifact-viewer-crash';

function requireRange(totalBytes: number, offset: number, length: number, what: string): void {
  if (offset < 0 || length < 0 || offset + length > totalBytes) {
    throw new Error(`${what} runs past the end of the minidump`);
  }
}

function readLocationDescriptor(view: DataView, offset: number): LocationDescriptor {
  return {
    dataSize: view.getUint32(offset, true),
    rva: view.getUint32(offset + 4, true),
  };
}

/**
 * Both stream lists in this file are a u32 count followed by fixed-size records,
 * optionally right-justified by four bytes. Returns where the array starts.
 */
function readStreamListStart(
  view: DataView,
  location: LocationDescriptor,
  count: number,
  recordSize: number,
  what: string
): number {
  const slack = location.dataSize - 4 - count * recordSize;
  if (slack !== 0 && slack !== STREAM_LIST_PADDING_BYTES) {
    throw new Error(`${what} has ${slack} bytes the ${recordSize}-byte stride does not explain`);
  }
  return location.rva + 4 + slack;
}

function readUtf16String(view: DataView, data: Uint8Array, rva: number): string {
  requireRange(data.byteLength, rva, 4, 'a module name length');
  const byteLength = view.getUint32(rva, true);
  if (byteLength > MAX_STRING_LENGTH) {
    throw new Error(`module name length ${byteLength} exceeds ${MAX_STRING_LENGTH}`);
  }
  if (byteLength % 2 !== 0) {
    throw new Error('module name length is not a whole number of UTF-16 units');
  }
  requireRange(data.byteLength, rva + 4, byteLength, 'a module name');
  return utf16Decoder.decode(data.subarray(rva + 4, rva + 4 + byteLength));
}

function readUtf8String(view: DataView, data: Uint8Array, rva: number): string {
  requireRange(data.byteLength, rva, 4, 'an annotation length');
  const byteLength = view.getUint32(rva, true);
  if (byteLength > MAX_STRING_LENGTH) {
    throw new Error(`annotation length ${byteLength} exceeds ${MAX_STRING_LENGTH}`);
  }
  requireRange(data.byteLength, rva + 4, byteLength, 'an annotation');
  return utf8Decoder.decode(data.subarray(rva + 4, rva + 4 + byteLength));
}

function readModuleNames(view: DataView, data: Uint8Array, location: LocationDescriptor): string[] {
  requireRange(data.byteLength, location.rva, location.dataSize, 'the module list stream');
  if (location.dataSize < 4) {
    throw new Error('the module list stream is too small to hold a count');
  }
  const count = view.getUint32(location.rva, true);
  if (count > MAX_MODULE_COUNT) {
    throw new Error(`module count ${count} exceeds ${MAX_MODULE_COUNT}`);
  }
  const arrayStart = readStreamListStart(
    view,
    location,
    count,
    MODULE_RECORD_SIZE,
    'the module list'
  );

  const moduleNames: string[] = [];
  for (let moduleIndex = 0; moduleIndex < count; moduleIndex += 1) {
    const recordOffset = arrayStart + moduleIndex * MODULE_RECORD_SIZE;
    // Module name RVAs point outside this stream's payload, so they resolve
    // against the whole file, never against the stream slice.
    const nameRva = view.getUint32(recordOffset + MODULE_NAME_RVA_OFFSET, true);
    moduleNames.push(readUtf16String(view, data, nameRva));
  }
  return moduleNames;
}

function readSimpleAnnotations(
  view: DataView,
  data: Uint8Array,
  location: LocationDescriptor
): Record<string, string> {
  requireRange(data.byteLength, location.rva, location.dataSize, 'the crashpad info stream');
  if (location.dataSize < MINIMUM_CRASHPAD_INFO_BYTES) {
    throw new Error('the crashpad info stream is too small to hold its location descriptors');
  }

  const dictionary = readLocationDescriptor(
    view,
    location.rva + CRASHPAD_SIMPLE_ANNOTATIONS_OFFSET
  );
  // Crashpad writes a zeroed descriptor when there are no simple annotations.
  // Following it would read the file signature as an entry count.
  if (dictionary.rva === 0 || dictionary.dataSize === 0) return {};

  requireRange(data.byteLength, dictionary.rva, dictionary.dataSize, 'the annotation dictionary');
  if (dictionary.dataSize < 4) {
    throw new Error('the annotation dictionary is too small to hold a count');
  }
  const count = view.getUint32(dictionary.rva, true);
  if (count > MAX_ANNOTATION_COUNT) {
    throw new Error(`annotation count ${count} exceeds ${MAX_ANNOTATION_COUNT}`);
  }
  const entriesStart = readStreamListStart(
    view,
    dictionary,
    count,
    ANNOTATION_ENTRY_SIZE,
    'the annotation dictionary'
  );

  const annotations: Record<string, string> = {};
  for (let entryIndex = 0; entryIndex < count; entryIndex += 1) {
    const entryOffset = entriesStart + entryIndex * ANNOTATION_ENTRY_SIZE;
    const key = readUtf8String(view, data, view.getUint32(entryOffset, true));
    const value = readUtf8String(view, data, view.getUint32(entryOffset + 4, true));
    annotations[key] = value;
  }
  return annotations;
}

/**
 * Read the loaded-image list, Crashpad's simple annotations, and the crash time
 * out of a raw minidump. Never throws: an unreadable dump comes back as
 * `ok: false` so the caller can leave the event alone.
 */
export function readMinidumpIdentity(data: Uint8Array): MinidumpIdentity {
  try {
    if (data.byteLength < MINIMUM_MINIDUMP_BYTES) {
      return { ok: false, reason: `minidump is only ${data.byteLength} bytes` };
    }

    // A big-endian dump fails this too, which is why it comes first.
    const signature = String.fromCharCode(...data.subarray(0, 4));
    if (signature !== MINIDUMP_SIGNATURE) {
      return { ok: false, reason: `signature is '${signature}', not '${MINIDUMP_SIGNATURE}'` };
    }

    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const streamCount = view.getUint32(HEADER_STREAM_COUNT_OFFSET, true);
    if (streamCount > MAX_STREAM_COUNT) {
      return { ok: false, reason: `stream count ${streamCount} exceeds ${MAX_STREAM_COUNT}` };
    }
    const streamDirectoryRva = view.getUint32(HEADER_STREAM_DIRECTORY_RVA_OFFSET, true);
    requireRange(
      data.byteLength,
      streamDirectoryRva,
      streamCount * DIRECTORY_ENTRY_SIZE,
      'the stream directory'
    );
    const timeDateStamp = view.getUint32(HEADER_TIME_DATE_STAMP_OFFSET, true);

    let moduleNames: string[] | undefined;
    let annotations: Record<string, string> | undefined;

    for (let streamIndex = 0; streamIndex < streamCount; streamIndex += 1) {
      const entryOffset = streamDirectoryRva + streamIndex * DIRECTORY_ENTRY_SIZE;
      const streamType = view.getUint32(entryOffset, true);
      if (streamType !== MODULE_LIST_STREAM_TYPE && streamType !== CRASHPAD_INFO_STREAM_TYPE) {
        continue;
      }
      const location = readLocationDescriptor(view, entryOffset + 4);
      if (streamType === MODULE_LIST_STREAM_TYPE) {
        moduleNames = readModuleNames(view, data, location);
      } else {
        annotations = readSimpleAnnotations(view, data, location);
      }
    }

    // Without the image list there is no ownership question to answer, so this
    // is a refusal to decide rather than a verdict of "not ours".
    if (!moduleNames) {
      return { ok: false, reason: 'minidump carries no module list stream' };
    }

    return {
      ok: true,
      moduleNames,
      mainModule: moduleNames[0],
      annotations: annotations ?? {},
      crashTime: timeDateStamp > 0 ? new Date(timeDateStamp * 1000) : undefined,
    };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : 'unreadable minidump' };
  }
}

/**
 * A prefix match that stops at a path-segment boundary. A bare `startsWith`
 * would read a sibling install as ours: `...\Programs\Kangentic` is a string
 * prefix of `...\Programs\KangenticBeta\injected.dll`, which shares no
 * directory with us at all. Both separators are accepted because the path being
 * tested comes from the crashed machine, not this one.
 */
function isUnderPathRoot(candidatePath: string, root: string): boolean {
  if (root.length === 0 || !candidatePath.startsWith(root)) return false;
  if (root.endsWith('/') || root.endsWith('\\')) return true;
  const characterAfterRoot = candidatePath.charAt(root.length);
  return characterAfterRoot === '' || characterAfterRoot === '/' || characterAfterRoot === '\\';
}

function isOurModule(modulePath: string, context: NativeCrashContext): boolean {
  const comparablePath = context.caseInsensitivePaths ? modulePath.toLowerCase() : modulePath;
  const comparableRoot = context.caseInsensitivePaths
    ? context.installRoot.toLowerCase()
    : context.installRoot;
  if (isUnderPathRoot(comparablePath, comparableRoot)) return true;

  // A basename match survives the app being moved between the crash and the
  // upload, which a path prefix on its own would not. It cannot collide with a
  // Kangentic checkout in the path either, because there `kangentic` is always a
  // directory component and never the file name.
  const comparableExecutable = context.caseInsensitivePaths
    ? context.appExecutableName.toLowerCase()
    : context.appExecutableName;
  if (comparableExecutable.length > 0 && moduleBasename(comparablePath) === comparableExecutable) {
    return true;
  }

  // The same relocation case for a helper process, whose basename is
  // `Kangentic Helper (GPU)` and never the main executable's. electron-builder
  // names the bundle and the executable from one `productName`, so our bundle
  // is `<executable>.app`. The leading `/` keeps the match on a segment
  // boundary, the same way isUnderPathRoot does. On Windows and Linux the
  // derived name (`Kangentic.exe.app`, `kangentic.app`) never appears in a
  // real path, so this needs no platform branch. It reads the raw path, not
  // comparablePath, for the same reason. A bundle only exists on macOS, where
  // caseInsensitivePaths is false. An unpackaged run passes an empty
  // executable name, because `Electron.app` would match every dev Electron
  // app; see resolveNativeCrashContext. The cost is a bundle the user renamed
  // and then moved between the crash and the upload. Its helper crashes now
  // read as foreign. A bundle renamed in place still keeps them through the
  // install root.
  if (context.appExecutableName.length === 0) return false;
  return modulePath.includes(`/${context.appExecutableName}.app${ELECTRON_FRAMEWORK_IN_BUNDLE}`);
}

/**
 * Swap the version in `Kangentic@0.39.0` while keeping whatever prefix is there,
 * so the bundler plugins stay the single source of the release naming.
 *
 * A release with no `@` is left alone rather than replaced with a bare version:
 * that would file the event under a release name no build ever published, which
 * is worse than the wrong-but-real tag. `native_crash.crashed_version` still
 * carries the truth in that case.
 */
function withReleaseVersion(release: string, version: string): string {
  const separator = release.lastIndexOf('@');
  return separator === -1 ? release : `${release.slice(0, separator + 1)}${version}`;
}

/**
 * Slack on the previous run's start time. Its record holds whole seconds of
 * uptime, rounded, and the dump's stamp truncates to the second, so each can
 * be up to a second early.
 */
const RUN_START_SLACK_MS = 2 * CRASH_TIME_RESOLUTION_MS;

/**
 * How far past a `failsafe` record's second a dump still counts as that quit.
 * Main writes the record and then runs `process.exit(1)`, and Electron's
 * teardown after it is where a quit-time GPU fatal can land (DESKTOP-W on
 * 0.71.0). Chosen against the fastest relaunch, not measured: an in-app restart
 * calls `app.relaunch()`, so the next process starts as this one exits, and if
 * it died before `initRunUptimeTracking` it reads this same stale record. An
 * Electron boot, a GPU launch and a failed relaunch ladder inside one second of
 * the old process's exit is not plausible, so one second keeps the teardown and
 * leaves that launch unplaced.
 */
const FAILSAFE_TEARDOWN_SLACK_MS = CRASH_TIME_RESOLUTION_MS;

/** The start of the whole second `ms` falls in, the resolution a dump's stamp has. */
function secondOf(ms: number): number {
  return Math.floor(ms / CRASH_TIME_RESOLUTION_MS) * CRASH_TIME_RESOLUTION_MS;
}

interface QuitState {
  /** Absent when nothing says either way. */
  quitBegun?: boolean;
  /** How the run the dump belongs to ended. Only for a dump found at startup. */
  previousRunExit?: RunExit;
  /** What began the quit the run crashed in. Only beside a `quitBegun` of `true` read from its record. */
  quitBy?: QuitBy;
}

/**
 * Whether the crashed run had begun quitting (DESKTOP-W). gpu-health.ts's
 * next-boot recovery acts only on a run that ended `abrupt`, so a browser fatal
 * at quit never engages it. Without this field the two cases look identical,
 * because a dump found at startup keeps no breadcrumbs.
 *
 * A live event is built in the session that crashed, so the shutdown flag
 * answers it. A dump found at startup is judged by the previous run's record,
 * but only when the dump falls inside that run: the scan can find a dump left
 * from an earlier run, and that record says nothing about it.
 *
 * - `abrupt`: no quit was recorded, so the run had not begun quitting.
 * - `clean`: the record's time is the moment performShutdown began, before its
 *   cleanup, so a crash from then on happened while quitting.
 * - `failsafe`: the record's time is when the hard failsafe fired, which is
 *   HARD_SHUTDOWN_DEADLINE_MS after the quit began at the earliest. A crash
 *   from the second of that start through the second after the record's is
 *   the quit. Anything else stays unknown, never `false`: a timer fires late
 *   when main's loop is busy, so the deadline before `at` is the LATEST the
 *   quit could have begun, and a crash just before it may still be quitting.
 *   Past the window it may be a later launch that died before it could write
 *   its own record (FAILSAFE_TEARDOWN_SLACK_MS).
 */
function resolveQuitState(
  foundAtStartup: boolean,
  crashTime: Date | undefined,
  context: NativeCrashContext
): QuitState {
  if (!foundAtStartup) return { quitBegun: context.shuttingDown };

  const previousRun = context.previousRun;
  if (!previousRun || !previousRun.lastAliveAt || !crashTime) return {};
  const lastAliveAt = Date.parse(previousRun.lastAliveAt);
  if (Number.isNaN(lastAliveAt)) return {};
  const runStartedAt = lastAliveAt - previousRun.uptimeSeconds * 1000;
  const crashedAt = crashTime.getTime();
  if (crashedAt < runStartedAt - RUN_START_SLACK_MS) return {};
  // DESKTOP-8C: an OS shutdown skips the exit drain on purpose and a user's quit can run it out,
  // and the two crash the same way. A crash before the quit began has no use for its cause.
  const begunBy = previousRun.quitBy ? { quitBy: previousRun.quitBy } : {};

  if (previousRun.exit === 'abrupt') return { quitBegun: false, previousRunExit: 'abrupt' };
  if (previousRun.exit === 'failsafe') {
    const quitBeganByInSecond = secondOf(lastAliveAt - HARD_SHUTDOWN_DEADLINE_MS);
    const teardownEndsInSecond = secondOf(lastAliveAt) + FAILSAFE_TEARDOWN_SLACK_MS;
    if (crashedAt >= quitBeganByInSecond && crashedAt <= teardownEndsInSecond) {
      return { quitBegun: true, previousRunExit: 'failsafe', ...begunBy };
    }
    return { previousRunExit: 'failsafe' };
  }
  // The dump's stamp is whole seconds, so compare it with the second the quit
  // began in. A crash in that same second counts as quitting.
  const quitBegun = crashedAt >= secondOf(lastAliveAt);
  return { quitBegun, previousRunExit: 'clean', ...(quitBegun ? begunBy : {}) };
}

function startedAfterCrash(appStartTime: unknown, crashTime: Date | undefined): boolean {
  if (typeof appStartTime !== 'string' || !crashTime) return false;
  const startedAt = Date.parse(appStartTime);
  if (Number.isNaN(startedAt)) return false;
  return startedAt > crashTime.getTime() + CRASH_TIME_RESOLUTION_MS;
}

/**
 * Rewrite a foreign crash's event, in place, into the one grouped warning.
 *
 * What stays is Kangentic's own scope context, which is no more than any other
 * event carries. What goes is everything that describes the foreign process or
 * could name it: the SDK's fatal-crash shape, the `event.process` and
 * `exit.reason` tags (the SDK sends every dump in the folder with the tags of
 * whichever of our own processes triggered the scan, so on a foreign dump both
 * describe the wrong process), the dump's own Crashpad annotations, which the
 * SDK read out of that process's memory, and the breadcrumbs. The breadcrumb
 * policy (src/shared/error-reporting/sentry-breadcrumbs.ts) keeps the `SHELL_EXEC` command line
 * out of the trail, but Node's child_process breadcrumb still carries the
 * spawned file's name, and a dump found at startup can carry an older build's
 * unfiltered trail, so either can name exactly the program the `module` tag
 * withholds. The module
 * name itself goes through reportableModuleName, so a user's own binary is
 * never named.
 */
function toForeignCrashWarning(
  event: ErrorEvent,
  identity: Extract<MinidumpIdentity, { ok: true }>,
  context: NativeCrashContext,
  foundAtStartup: boolean
): ErrorEvent {
  event.level = 'warning';
  event.message = FOREIGN_CRASH_MESSAGE;
  event.fingerprint = [...FOREIGN_CRASH_FINGERPRINT];
  delete event.exception;
  delete event.breadcrumbs;

  const tags: NonNullable<ErrorEvent['tags']> = {
    ...event.tags,
    module: reportableModuleName(identity.mainModule),
  };
  delete tags['event.process'];
  delete tags['exit.reason'];
  event.tags = tags;

  const electronContext = event.contexts?.electron;
  if (electronContext) {
    for (const key of Object.keys(electronContext)) {
      if (key.startsWith(CRASHPAD_ANNOTATION_KEY_PREFIX)) delete electronContext[key];
    }
  }

  // Enough to tell the one-time tail of dumps written before an upgrade from the
  // residue that follows it. No `_version`: on a foreign dump that is the other
  // program's version, which can be a user project's own.
  event.contexts = {
    ...event.contexts,
    native_crash: {
      crash_time: identity.crashTime?.toISOString(),
      uploaded_by_version: context.appVersion,
      found_at_startup: foundAtStartup,
    },
  };
  return event;
}

/**
 * Whether the SDK attributed this native crash to a page that holds the user's
 * content, a Browser pane page or the Artifacts viewer: its `getRendererName`
 * returned BROWSER_GUEST_RENDERER_NAME or ARTIFACT_VIEWER_RENDERER_NAME for the crashed
 * WebContents (renderer-classification.ts). Only the live `render-process-gone`
 * path can stamp it; a guest dump found at the next startup has no WebContents
 * to ask and stays an ordinary renderer crash.
 */
export function isGuestPageCrashEvent(event: ErrorEvent): boolean {
  const crashedProcess = event.tags?.['event.process'];
  return crashedProcess === BROWSER_GUEST_RENDERER_NAME || crashedProcess === ARTIFACT_VIEWER_RENDERER_NAME;
}

/**
 * Put back the 'renderer' tag on a live renderer crash in one of our own windows.
 *
 * The SDK's live renderer-crash path tags `getRendererName(contents) || 'unknown'`
 * (sendRendererCrash in its sentry-minidump integration), unlike its other paths,
 * which fall back to 'renderer'. Once getRendererName is set
 * (renderer-classification.ts), our own windows, which it leaves unnamed, arrive as
 * 'unknown', the same tag a dump whose annotations the SDK could not read gets
 * (DESKTOP-E above). The dump's own `process_type` annotation still says renderer,
 * and the SDK copies it into `contexts.electron`, so this restores the tag the event
 * carried before the option was set. tests/unit/sentry-guest-crash-contract.test.ts
 * pins both halves of that against the installed SDK.
 */
export function restoreOwnRendererProcessTag(event: ErrorEvent): void {
  const tags = event.tags;
  if (!tags || tags['event.environment'] !== 'native' || tags['event.process'] !== 'unknown') return;
  const processType = event.contexts?.electron?.[`${CRASHPAD_ANNOTATION_KEY_PREFIX}process_type`];
  if (typeof processType !== 'string' || processType.replace('-process', '') !== 'renderer') return;
  tags['event.process'] = 'renderer';
}

/**
 * Rewrite a Browser pane page's crash, in place, into one grouped warning that
 * keeps the counts and drops the page.
 *
 * The page is the user's dev app or whatever site they opened in the pane, not
 * Kangentic, and its crash event carries it in three places: the page URL in
 * `contexts.electron.crashed_url`, the page's JavaScript stack (Electron 42+ writes
 * it into a Crashpad annotation as a guest nears its heap limit, and the SDK
 * parses that into `exception` frames), and whatever else Chromium put in the
 * dump's annotations. All three go, and so does the dump itself, which holds
 * the page's memory; the caller strips that attachment. What stays is enough to
 * see whether guests crash and why: the exit reason and code
 * (`contexts.electron.details`), the versions, the OS, and our own scope.
 * Breadcrumbs stay because the breadcrumb policy (src/shared/error-reporting/sentry-breadcrumbs.ts)
 * already drops every guest URL from them.
 *
 * The Artifacts viewer's crash loses the same things, since its page draws what an
 * agent wrote or a copied web page, and takes its own title and grouping.
 */
export function toGuestPageCrashWarning(event: ErrorEvent): ErrorEvent {
  const exitReason = event.tags?.['exit.reason'];
  event.level = 'warning';
  const isArtifactViewer = event.tags?.['event.process'] === ARTIFACT_VIEWER_RENDERER_NAME;
  event.message = isArtifactViewer ? ARTIFACT_VIEWER_CRASH_MESSAGE : BROWSER_GUEST_CRASH_MESSAGE;
  const fingerprintPrefix = isArtifactViewer ? ARTIFACT_VIEWER_CRASH_FINGERPRINT_PREFIX : BROWSER_GUEST_CRASH_FINGERPRINT_PREFIX;
  event.fingerprint = [fingerprintPrefix, typeof exitReason === 'string' ? exitReason : 'unknown'];
  delete event.exception;

  const electronContext = event.contexts?.electron;
  if (electronContext) {
    delete electronContext.crashed_url;
    for (const key of Object.keys(electronContext)) {
      if (key.startsWith(CRASHPAD_ANNOTATION_KEY_PREFIX)) delete electronContext[key];
    }
  }
  return event;
}

/**
 * Decide what to do with a native crash event, given what its minidump says.
 *
 * A crash that loaded none of our images becomes the grouped foreign-crash
 * warning. Otherwise the event is corrected in place: the breadcrumbs and, where
 * they provably describe the uploading run rather than the crashed one, the
 * release tag and the app context.
 */
export function correctNativeCrashEvent(
  event: ErrorEvent,
  identity: MinidumpIdentity,
  context: NativeCrashContext
): NativeCrashDecision {
  // An unreadable dump is not evidence of anything. Keep the event.
  if (!identity.ok) return { action: 'keep', event };

  // Only a dump FOUND AT STARTUP describes a process this one did not watch die.
  // The SDK's other two native paths fire from `render-process-gone` and
  // `child-process-gone` in the running session: they build the event fresh, so
  // its scope really is the crashed session's, and they are the only paths that
  // stamp `exit.reason`. The startup scan is the one that replays a stored
  // previous-run scope, and the one whose scope can therefore belong to a
  // different run entirely. Correcting the other two would delete a good trail.
  // Read before the foreign branch, which deletes that tag.
  const foundAtStartup = event.tags?.['exit.reason'] === undefined;

  if (
    identity.moduleNames.length > 0 &&
    !identity.moduleNames.some((moduleName) => isOurModule(moduleName, context))
  ) {
    return {
      action: 'foreign',
      event: toForeignCrashWarning(event, identity, context, foundAtStartup),
    };
  }

  // Normalized once, because three separate guards below read this and two of
  // them test truthiness while a third tested only `undefined`. An empty
  // `_version` would have passed the third, deleting the app context's memory
  // and start-time fields and reporting `scope_corrected` while leaving the
  // version it was supposed to correct untouched.
  const crashedVersion = identity.annotations[CRASHED_VERSION_ANNOTATION] || undefined;

  let releaseCorrected = false;
  let scopeCorrected = false;

  if (foundAtStartup) {
    // The SDK applies the stored previous-run scope and then the CURRENT scope's
    // breadcrumbs on top, so a startup-found event carries some of the uploading
    // session's trail and the two runs cannot be separated after the fact.
    delete event.breadcrumbs;

    if (crashedVersion && event.release) {
      const correctedRelease = withReleaseVersion(event.release, crashedVersion);
      if (correctedRelease !== event.release) {
        event.release = correctedRelease;
        releaseCorrected = true;
      }
    }

    // Unlike breadcrumbs this block comes wholesale from one run, so it is either
    // the crashed run's and worth keeping, or the uploader's and worth correcting.
    const appContext = event.contexts?.app;
    if (appContext) {
      const describesTheUploader =
        startedAfterCrash(appContext.app_start_time, identity.crashTime) ||
        (crashedVersion !== undefined &&
          typeof appContext.app_version === 'string' &&
          appContext.app_version !== crashedVersion);
      if (describesTheUploader) {
        if (crashedVersion) appContext.app_version = crashedVersion;
        delete appContext.app_start_time;
        delete appContext.app_memory;
        delete appContext.free_memory;
        // DESKTOP-16: `host_memory` (error-reporting.ts's setHostMemoryContext)
        // is a top-level context, not nested under `app`, but it has the exact
        // same hazard as app_memory/free_memory above - a startup-found dump's
        // persisted scope can describe the UPLOADING run's memory rather than
        // the crashed run's. Prune it under the same condition.
        delete event.contexts?.host_memory;
        // The low-memory census rides the same persisted scope, with the same hazard.
        delete event.contexts?.host_memory_census;
        scopeCorrected = true;
      }
    }
  }

  const quitState = resolveQuitState(foundAtStartup, identity.crashTime, context);
  // Only a definite `true`. Unknown keeps default grouping, so a dump the run
  // record cannot place stays with the mid-run issue rather than hiding.
  if (quitState.quitBegun === true) {
    event.fingerprint = [...QUIT_BEGUN_CRASH_FINGERPRINT];
  }

  event.contexts = {
    ...event.contexts,
    native_crash: {
      crash_time: identity.crashTime?.toISOString(),
      crashed_version: crashedVersion,
      uploaded_by_version: context.appVersion,
      main_module: identity.mainModule ? moduleBasename(identity.mainModule) : undefined,
      module_count: identity.moduleNames.length,
      found_at_startup: foundAtStartup,
      release_corrected: releaseCorrected,
      scope_corrected: scopeCorrected,
      // Spread so an unknown leaves the key out entirely, which reads
      // differently from `false` when triaging.
      ...(quitState.quitBegun !== undefined ? { quit_begun: quitState.quitBegun } : {}),
      ...(quitState.previousRunExit !== undefined ? { previous_run_exit: quitState.previousRunExit } : {}),
      ...(quitState.quitBy !== undefined ? { quit_by: quitState.quitBy } : {}),
    },
  };

  return { action: 'keep', event };
}
