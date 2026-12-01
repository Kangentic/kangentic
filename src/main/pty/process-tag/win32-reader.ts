/**
 * Windows reader: no Windows API exposes another process's environment, so the
 * tag is read out of the target's PEB with koffi (an FFI with prebuilt
 * binaries, loaded only here and only on win32).
 *
 * Per process: Toolhelp gives pid and ppid; a process outside the caller's
 * Windows session (services, lsass, other users) is never opened, since the
 * session check needs no handle; one inside gets a limited-rights handle for
 * its creation time and token user; and only one owned by the caller's user is
 * opened again with `PROCESS_VM_READ`, so no read is ever attempted against an
 * antivirus, system, or other user's process. The environment block is read into a
 * Buffer this module allocates, searched for the tag, and dropped: only the
 * tag's value leaves this file. A 32-bit (WOW64) target is read through its
 * 32-bit PEB. The offsets (ProcessParameters 0x20, Environment 0x80,
 * EnvironmentSize 0x3f0; 32-bit 0x10, 0x48, 0x290) are unchanged from Windows
 * 10 through 11 24H2. The block read is the LIVE one, and `EnvironmentSize`
 * stays current when the process rewrites it (measured on Windows 11 after a
 * 200 KB grow, a 150 KB shrink, and 500 writes), so a process that deletes the
 * tag from itself reads as untagged. Same-user processes that refuse the
 * `PROCESS_VM_READ` open are elevated, or harden their own DACL, and are
 * counted as unreadable.
 *
 * The same read takes the working directory (`CurrentDirectory.DosPath`,
 * 0x38 on 64-bit and 0x24 on 32-bit; both measured on a Windows runner,
 * including a 32-bit adb). A path in 8.3 form (`RUNNER~1`) is expanded with
 * `GetLongPathNameW`, since the task's directories are compared in long form.
 * The roles (`process-scan.ts`): `EnumWindows` once per scan for the pids that
 * own a top-level window the user can see, and the console hosts by image name.
 * A window makes a visible app only of a tagged process or one below it, as on
 * Linux and macOS, and only when the user can see it: visible, with area.
 * Windows Terminal breaks both otherwise. It owns a real window and every
 * tab's shell is its child, and it shows a pseudo console window for each tab,
 * attributed to the tab's shell, at 0 by 0 (measured on 1.24: owned by
 * Terminal's window, `WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE`). Either one read
 * as a visible app protects everything the tab runs. A minimized window keeps
 * its area (160 by 28 at -32000), and so does a classic console window.
 *
 * `describe` reads `ImagePathName` and `CommandLine` (0x60 and 0x70 on 64-bit,
 * 0x38 and 0x40 on 32-bit) for the few processes a reap reports, splits the
 * command line in place, and returns only the label `process-label.ts` derives.
 *
 * A kill reopens the pid with `PROCESS_TERMINATE`, re-checks the creation time
 * on that handle, and terminates through the same handle, so a pid reused since
 * the scan is never touched.
 *
 * `isRunning`, the leftover list's recheck of a process it still shows,
 * opens only the limited handle: creation time for identity, then the exit
 * code, since an exited process stays openable while another handle holds it.
 * It lists processes only when the open fails, to tell gone from refused, and
 * reuses that listing for a second, so a recheck of many such processes takes
 * one snapshot.
 *
 * The loop yields to the event loop every few processes: a full scan measured
 * ~30 ms for ~460 processes, and the pty host carries every terminal byte.
 * `CreateToolhelp32Snapshot` itself is one native call of about 5.7 ms (410
 * processes), so it runs on the thread pool through koffi's async call; the
 * longest stretch the listing then holds the loop measured 0.36 ms (median of
 * 20) and 0.66 ms at most.
 *
 * `listWin32Processes` is that listing alone, and answers the background-shell
 * watcher's process table in the pty host (`host-process-table.ts`).
 *
 * `connections` reads the machine's TCP table with `GetExtendedTcpTable`
 * (`TCP_TABLE_OWNER_PID_ALL`, IPv4 and IPv6), which names each socket's owning
 * pid and needs no process handle at all. The pairing is `local-connections.ts`;
 * no address or port leaves this file.
 */

import { recordSyncSpan, timeSyncWork } from '../../diagnostics/event-loop-lag';
import { TASK_PROCESS_TAG_ENV } from './task-process-tag';
import { isFileFrom, labelProcess, splitWindowsCommandLine } from './process-label';
import { ipv4FromBytes, ipv6FromBytes, listeningPidsOf, pairLocalConnections, type SocketRow } from './local-connections';
import { ScanStepError, seedsAndDescendants, type KillStrength, type LocalConnectionRead, type ProcessScan, type ProcessScanOptions, type ScannedProcess, type TaggedProcessReader } from './process-scan';
import type { DeadRootOrphanApi } from '../host/dead-root-orphans';

/** The part of koffi this reader uses. */
type KoffiApi = Pick<typeof import('koffi'), 'load' | 'struct' | 'array' | 'sizeof' | 'address' | 'proto' | 'register' | 'unregister' | 'pointer'>;
type NativeHandle = unknown;

const TH32CS_SNAPPROCESS = 0x2;
const PROCESS_TERMINATE = 0x0001;
const PROCESS_VM_READ = 0x0010;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const TOKEN_QUERY = 0x0008;
const TOKEN_USER_CLASS = 1;
const PROCESS_BASIC_INFORMATION_CLASS = 0;
const PROCESS_WOW64_INFORMATION_CLASS = 26;
const INVALID_HANDLE_ADDRESS = 0xFFFFFFFFFFFFFFFFn;
const MAX_ENVIRONMENT_BYTES = 1024 * 1024;
const MAX_PATH_BYTES = 32767 * 2;
const YIELD_EVERY_PROCESSES = 16;
const CONSOLE_HOST_IMAGES = new Set(['conhost.exe', 'openconsole.exe']);
/**
 * `GetExitCodeProcess`'s answer for a process that has not exited. A process
 * that exits with 259 itself reads as running too: the scan then treats it as
 * it did before `exited` existed, and a recheck keeps its row until the
 * process is gone. Both fail safe.
 */
const STILL_ACTIVE = 259;
/**
 * How long `isRunning` reuses a process listing it had to take, so a recheck
 * of many processes that will not open (ended, or refused) takes one snapshot.
 */
const RUNNING_CHECK_LISTING_REUSE_MS = 1000;
/** 100 ns FILETIME ticks between 1601-01-01 and the Unix epoch. */
const FILETIME_UNIX_EPOCH_TICKS = 116444736000000000n;
const AF_INET = 2;
const AF_INET6 = 23;
const TCP_TABLE_OWNER_PID_ALL = 5;
const NO_ERROR = 0;
const ERROR_INSUFFICIENT_BUFFER = 122;
const MIB_TCP_STATE_LISTEN = 2;
const MIB_TCP_STATE_ESTAB = 5;
/** `MIB_TCPROW_OWNER_PID` and `MIB_TCP6ROW_OWNER_PID`, after the table's 4-byte count. */
const TCP4_ROW_BYTES = 24;
const TCP6_ROW_BYTES = 56;
const INITIAL_TCP_TABLE_BYTES = 64 * 1024;
/** Calls to size the table before giving up: it can grow between two calls. */
const TCP_TABLE_ATTEMPTS = 4;

interface Win32Api {
  koffi: KoffiApi;
  processEntrySize: number;
  /** `CreateToolhelp32Snapshot` on the thread pool, off the event loop. */
  createSnapshot(flags: number, pid: number): Promise<NativeHandle>;
  processFirst(snapshot: NativeHandle, entry: ProcessEntry): number;
  processNext(snapshot: NativeHandle, entry: ProcessEntry): number;
  openProcess(access: number, inherit: number, pid: number): NativeHandle;
  closeHandle(handle: NativeHandle): number;
  getCurrentProcess(): NativeHandle;
  processIdToSessionId(pid: number, sessionOut: number[]): number;
  isWow64Process(handle: NativeHandle, wowOut: number[]): number;
  getProcessTimes(handle: NativeHandle, creation: bigint[], exit: bigint[], kernel: bigint[], user: bigint[]): number;
  getExitCodeProcess(handle: NativeHandle, exitCode: number[]): number;
  readProcessMemory(handle: NativeHandle, address: bigint, buffer: Buffer, size: number, bytesRead: null): number;
  terminateProcess(handle: NativeHandle, exitCode: number): number;
  openProcessToken(handle: NativeHandle, access: number, tokenOut: NativeHandle[]): number;
  getTokenInformation(token: NativeHandle, infoClass: number, buffer: Buffer, length: number, returnLength: number[]): number;
  queryInformationProcess(handle: NativeHandle, infoClass: number, buffer: Buffer, length: number, returnLength: number[]): number;
  getLongPathName(shortPath: string, buffer: Buffer, characters: number): number;
  /**
   * `K32GetProcessMemoryInfo` into a `PROCESS_MEMORY_COUNTERS_EX` buffer. The
   * handle needs `PROCESS_QUERY_LIMITED_INFORMATION` and `PROCESS_VM_READ`, so
   * only the environment read's handle, past both gates, is ever passed.
   */
  getProcessMemoryInfo(handle: NativeHandle, counters: Buffer, size: number): number;
  /** Every visible top-level window, with its owner's pid and its size. */
  visibleWindows(): VisibleWindow[];
  /** `GetExtendedTcpTable`: fills `table`, or returns `ERROR_INSUFFICIENT_BUFFER` with the size it needs in `size[0]`. */
  getExtendedTcpTable(table: Buffer, size: number[], order: number, family: number, tableClass: number, reserved: number): number;
}

/** A top-level window `IsWindowVisible` reports, as `GetWindowRect` sizes it. */
export interface VisibleWindow {
  pid: number;
  width: number;
  height: number;
}

/** `GetWindowRect`'s out parameter, as koffi decodes it. */
export interface WindowRect {
  left?: number;
  top?: number;
  right?: number;
  bottom?: number;
}

interface ProcessEntry {
  dwSize: number;
  th32ProcessID?: number;
  th32ParentProcessID?: number;
  szExeFile?: string;
}

let apiPromise: Promise<Win32Api> | null = null;

async function loadWin32Api(): Promise<Win32Api> {
  // A CommonJS package imported dynamically from the CJS bundle arrives as its
  // namespace with the exports under `default`; vitest hands the exports over
  // directly. Either way the functions below are the same ones.
  const imported = await import('koffi');
  const koffi: KoffiApi = imported.default ?? imported;
  const kernel32 = koffi.load('kernel32.dll');
  const advapi32 = koffi.load('advapi32.dll');
  const ntdll = koffi.load('ntdll.dll');
  const user32 = koffi.load('user32.dll');
  const iphlpapi = koffi.load('iphlpapi.dll');
  const processEntry = koffi.struct('KANGENTIC_PROCESSENTRY32W', {
    dwSize: 'uint32',
    cntUsage: 'uint32',
    th32ProcessID: 'uint32',
    th32DefaultHeapID: 'uintptr_t',
    th32ModuleID: 'uint32',
    cntThreads: 'uint32',
    th32ParentProcessID: 'uint32',
    pcPriClassBase: 'int32',
    dwFlags: 'uint32',
    szExeFile: koffi.array('char16_t', 260, 'String'),
  });
  koffi.struct('KANGENTIC_RECT', { left: 'int32', top: 'int32', right: 'int32', bottom: 'int32' });
  const enumWindowsProc = koffi.proto('bool __stdcall KangenticEnumWindowsProc(void *hwnd, intptr_t lparam)');
  const enumWindows = user32.func('bool __stdcall EnumWindows(KangenticEnumWindowsProc *callback, intptr_t lparam)');
  const isWindowVisible = user32.func('bool __stdcall IsWindowVisible(void *hwnd)');
  const getWindowThreadProcessId = user32.func('uint32 __stdcall GetWindowThreadProcessId(void *hwnd, _Out_ uint32 *pid)');
  const getWindowRect = user32.func('bool __stdcall GetWindowRect(void *hwnd, _Out_ KANGENTIC_RECT *rect)');
  const visibleWindows = (): VisibleWindow[] => {
    const windows: VisibleWindow[] = [];
    const callback = koffi.register((hwnd: unknown) => {
      if (isWindowVisible(hwnd)) {
        const pid = [0];
        getWindowThreadProcessId(hwnd, pid);
        const rect: WindowRect = {};
        const sized = getWindowRect(hwnd, rect);
        if (pid[0] > 0) windows.push({ pid: pid[0], ...windowSize(sized, rect) });
      }
      return true;
    }, koffi.pointer(enumWindowsProc));
    try {
      enumWindows(callback, 0);
    } finally {
      koffi.unregister(callback);
    }
    return windows;
  };
  const createToolhelpSnapshot = kernel32.func('void *CreateToolhelp32Snapshot(uint32 flags, uint32 pid)');
  return {
    koffi,
    processEntrySize: koffi.sizeof(processEntry),
    createSnapshot: (flags, pid) => new Promise((resolve, reject) => {
      createToolhelpSnapshot.async(flags, pid, (error: unknown, snapshot: NativeHandle) => {
        if (error) reject(error);
        else resolve(snapshot);
      });
    }),
    processFirst: kernel32.func('int Process32FirstW(void *snapshot, _Inout_ KANGENTIC_PROCESSENTRY32W *entry)'),
    processNext: kernel32.func('int Process32NextW(void *snapshot, _Inout_ KANGENTIC_PROCESSENTRY32W *entry)'),
    openProcess: kernel32.func('void *OpenProcess(uint32 access, int inherit, uint32 pid)'),
    closeHandle: kernel32.func('int CloseHandle(void *handle)'),
    getCurrentProcess: kernel32.func('void *GetCurrentProcess()'),
    processIdToSessionId: kernel32.func('int ProcessIdToSessionId(uint32 pid, _Out_ uint32 *sessionId)'),
    isWow64Process: kernel32.func('int IsWow64Process(void *handle, _Out_ int *isWow64)'),
    getProcessTimes: kernel32.func('int GetProcessTimes(void *handle, _Out_ uint64_t *creation, _Out_ uint64_t *exit, _Out_ uint64_t *kernel, _Out_ uint64_t *user)'),
    getExitCodeProcess: kernel32.func('int GetExitCodeProcess(void *handle, _Out_ uint32 *exitCode)'),
    readProcessMemory: kernel32.func('int ReadProcessMemory(void *handle, uintptr_t address, _Out_ uint8_t *buffer, size_t size, void *bytesRead)'),
    terminateProcess: kernel32.func('int TerminateProcess(void *handle, uint32 exitCode)'),
    openProcessToken: advapi32.func('int OpenProcessToken(void *process, uint32 access, _Out_ void **token)'),
    getTokenInformation: advapi32.func('int GetTokenInformation(void *token, int32 infoClass, _Out_ uint8_t *buffer, uint32 length, _Out_ uint32 *returnLength)'),
    queryInformationProcess: ntdll.func('int32 NtQueryInformationProcess(void *handle, int32 infoClass, _Out_ uint8_t *buffer, uint32 length, _Out_ uint32 *returnLength)'),
    getLongPathName: kernel32.func('uint32 GetLongPathNameW(const char16_t *shortPath, _Out_ uint8_t *buffer, uint32 characters)'),
    getProcessMemoryInfo: kernel32.func('int K32GetProcessMemoryInfo(void *process, _Out_ uint8_t *counters, uint32 size)'),
    visibleWindows,
    getExtendedTcpTable: iphlpapi.func('uint32 __stdcall GetExtendedTcpTable(_Out_ uint8_t *table, _Inout_ uint32 *size, int order, uint32 family, int tableClass, uint32 reserved)'),
  };
}

/**
 * A window's size from `GetWindowRect`. A rect that could not be read counts
 * as no area, like the pseudo console window, whatever the out parameter holds.
 */
export function windowSize(sized: boolean, rect: WindowRect): { width: number; height: number } {
  if (!sized) return { width: 0, height: 0 };
  return { width: (rect.right ?? 0) - (rect.left ?? 0), height: (rect.bottom ?? 0) - (rect.top ?? 0) };
}

/**
 * The pids that own a window the user can see: a visible one with area. A
 * zero-area window is no evidence, whatever its class (see the header).
 */
export function userVisibleWindowPids(windows: readonly VisibleWindow[]): Set<number> {
  const pids = new Set<number>();
  for (const topLevelWindow of windows) {
    if (topLevelWindow.width > 0 && topLevelWindow.height > 0) pids.add(topLevelWindow.pid);
  }
  return pids;
}

function isNullHandle(api: Win32Api, handle: NativeHandle): boolean {
  if (handle === null || handle === undefined) return true;
  const address = api.koffi.address(handle);
  return address === 0n || address === INVALID_HANDLE_ADDRESS;
}

/**
 * The tag's value in a UTF-16LE environment block, or null. Windows variable
 * names are case-insensitive. Only the value is copied out.
 */
export function findTagInWindowsEnvironment(block: Buffer): string | null {
  const text = block.toString('utf16le');
  const terminator = text.indexOf('\u0000\u0000');
  const usable = terminator >= 0 ? text.slice(0, terminator) : text;
  const wanted = `${TASK_PROCESS_TAG_ENV}=`;
  let entryStart = 0;
  while (entryStart < usable.length) {
    let entryEnd = usable.indexOf('\u0000', entryStart);
    if (entryEnd < 0) entryEnd = usable.length;
    if (
      entryEnd - entryStart >= wanted.length
      && usable.slice(entryStart, entryStart + wanted.length).toUpperCase() === wanted
    ) {
      return usable.slice(entryStart + wanted.length, entryEnd);
    }
    entryStart = entryEnd + 1;
  }
  return null;
}

/** The SID bytes a TOKEN_USER buffer carries after its 16-byte header (x64). */
function sidBytesFromTokenUser(buffer: Buffer, length: number): Buffer | null {
  const sidOffset = 16;
  if (length < sidOffset + 8) return null;
  const revision = buffer[sidOffset];
  const subAuthorityCount = buffer[sidOffset + 1];
  if (revision !== 1 || subAuthorityCount > 15) return null;
  const sidLength = 8 + 4 * subAuthorityCount;
  if (sidOffset + sidLength > length) return null;
  return Buffer.from(buffer.subarray(sidOffset, sidOffset + sidLength));
}

function readTokenUserSid(api: Win32Api, processHandle: NativeHandle): Buffer | null {
  const tokenOut: NativeHandle[] = [null];
  if (!api.openProcessToken(processHandle, TOKEN_QUERY, tokenOut) || isNullHandle(api, tokenOut[0])) return null;
  try {
    const buffer = Buffer.alloc(256);
    const returned = [0];
    if (!api.getTokenInformation(tokenOut[0], TOKEN_USER_CLASS, buffer, buffer.length, returned)) return null;
    return sidBytesFromTokenUser(buffer, returned[0]);
  } finally {
    api.closeHandle(tokenOut[0]);
  }
}

function readCreationTime(api: Win32Api, handle: NativeHandle): bigint | null {
  const creation = [0n];
  const unused = [0n];
  if (!api.getProcessTimes(handle, creation, unused, unused, unused)) return null;
  return creation[0] > 0n ? creation[0] : null;
}

/** The exit time, once the exit code says the process has exited; null while it runs or when either read fails. */
function readExitTime(api: Win32Api, handle: NativeHandle): bigint | null {
  const exitCode = exitCodeOf(api, handle);
  if (exitCode === null || exitCode === STILL_ACTIVE) return null;
  const exit = [0n];
  const unused = [0n];
  if (!api.getProcessTimes(handle, unused, exit, unused, unused)) return null;
  return exit[0] > 0n ? exit[0] : null;
}

/**
 * `PROCESS_BASIC_INFORMATION.InheritedFromUniqueProcessId` (offset 40 on
 * 64-bit), read on the handle itself, so it names the parent of exactly the
 * process the handle holds. The 48-byte layout is the 64-bit one, as the PEB
 * reads here assume: a 32-bit host's call fails on the length and reads null,
 * so `pinRoot` takes no pin.
 */
function readParentPid(api: Win32Api, handle: NativeHandle): number | null {
  const basicInformation = Buffer.alloc(48);
  const returned = [0];
  if (api.queryInformationProcess(handle, PROCESS_BASIC_INFORMATION_CLASS, basicInformation, 48, returned) !== 0) return null;
  return Number(basicInformation.readBigUInt64LE(40));
}

/** The process's exit code (`STILL_ACTIVE` while it runs), or null when the call failed. */
function exitCodeOf(api: Win32Api, handle: NativeHandle): number | null {
  const exitCode = [0];
  return api.getExitCodeProcess(handle, exitCode) !== 0 ? exitCode[0] : null;
}

/**
 * For the scan: true only when the exit code says so. A call that fails reads
 * as still running, so the scan reads the process as it always did, where
 * `isRunning` answers unknown instead.
 */
function hasExited(api: Win32Api, handle: NativeHandle): boolean {
  const exitCode = exitCodeOf(api, handle);
  return exitCode !== null && exitCode !== STILL_ACTIVE;
}

function readRemote(api: Win32Api, handle: NativeHandle, address: bigint, size: number): Buffer | null {
  if (address === 0n || size <= 0) return null;
  const buffer = Buffer.alloc(size);
  return api.readProcessMemory(handle, address, buffer, size, null) ? buffer : null;
}

/** The environment block and working directory a PEB read returns. */
interface ProcessParameters {
  environment: Buffer | null;
  workingDirectory: string | null;
}

/**
 * Read a UNICODE_STRING's text: a 16-bit byte length at `address`, and the
 * buffer pointer `pointerOffset` bytes in (8 on 64-bit, 4 on 32-bit).
 */
function readUnicodeString(api: Win32Api, handle: NativeHandle, address: bigint, pointerOffset: number, pointerSize: number): string | null {
  const header = readRemote(api, handle, address, pointerOffset + pointerSize);
  if (!header) return null;
  const length = header.readUInt16LE(0);
  if (length === 0 || length > MAX_PATH_BYTES) return null;
  const pointer = pointerSize === 8 ? header.readBigUInt64LE(pointerOffset) : BigInt(header.readUInt32LE(pointerOffset));
  const text = readRemote(api, handle, pointer, length);
  return text ? text.toString('utf16le') : null;
}

/** Read through the native (64-bit) PEB. */
function readNativeParameters(api: Win32Api, handle: NativeHandle): ProcessParameters | null {
  const basicInformation = Buffer.alloc(48);
  const returned = [0];
  if (api.queryInformationProcess(handle, PROCESS_BASIC_INFORMATION_CLASS, basicInformation, 48, returned) !== 0) return null;
  const pebAddress = basicInformation.readBigUInt64LE(8);
  const parametersPointer = readRemote(api, handle, pebAddress + 0x20n, 8);
  if (!parametersPointer) return null;
  const parametersAddress = parametersPointer.readBigUInt64LE(0);
  const workingDirectory = readUnicodeString(api, handle, parametersAddress + 0x38n, 8, 8);
  const environmentPointer = readRemote(api, handle, parametersAddress + 0x80n, 8);
  const environmentSize = readRemote(api, handle, parametersAddress + 0x3f0n, 8);
  if (!environmentPointer || !environmentSize) return { environment: null, workingDirectory };
  const size = Math.min(Number(environmentSize.readBigUInt64LE(0)), MAX_ENVIRONMENT_BYTES);
  return { environment: readRemote(api, handle, environmentPointer.readBigUInt64LE(0), size), workingDirectory };
}

/** Read through a WOW64 process's 32-bit PEB. */
function readWow64Parameters(api: Win32Api, handle: NativeHandle): ProcessParameters | null {
  const wowInformation = Buffer.alloc(8);
  const returned = [0];
  if (api.queryInformationProcess(handle, PROCESS_WOW64_INFORMATION_CLASS, wowInformation, 8, returned) !== 0) return null;
  const peb32Address = wowInformation.readBigUInt64LE(0);
  const parametersPointer = readRemote(api, handle, peb32Address + 0x10n, 4);
  if (!parametersPointer) return null;
  const parametersAddress = BigInt(parametersPointer.readUInt32LE(0));
  const workingDirectory = readUnicodeString(api, handle, parametersAddress + 0x24n, 4, 4);
  const environmentPointer = readRemote(api, handle, parametersAddress + 0x48n, 4);
  const environmentSize = readRemote(api, handle, parametersAddress + 0x290n, 4);
  if (!environmentPointer || !environmentSize) return { environment: null, workingDirectory };
  const size = Math.min(environmentSize.readUInt32LE(0), MAX_ENVIRONMENT_BYTES);
  return { environment: readRemote(api, handle, BigInt(environmentPointer.readUInt32LE(0)), size), workingDirectory };
}

/** The image path and command line, read only by `describe` and parsed in place. */
interface ProcessCommand {
  imagePath: string | null;
  commandLine: string | null;
}

/** ImagePathName (0x60) and CommandLine (0x70) through the native PEB. */
function readNativeCommand(api: Win32Api, handle: NativeHandle): ProcessCommand | null {
  const basicInformation = Buffer.alloc(48);
  const returned = [0];
  if (api.queryInformationProcess(handle, PROCESS_BASIC_INFORMATION_CLASS, basicInformation, 48, returned) !== 0) return null;
  const parametersPointer = readRemote(api, handle, basicInformation.readBigUInt64LE(8) + 0x20n, 8);
  if (!parametersPointer) return null;
  const parametersAddress = parametersPointer.readBigUInt64LE(0);
  return {
    imagePath: readUnicodeString(api, handle, parametersAddress + 0x60n, 8, 8),
    commandLine: readUnicodeString(api, handle, parametersAddress + 0x70n, 8, 8),
  };
}

/** ImagePathName (0x38) and CommandLine (0x40) through a WOW64 process's 32-bit PEB. */
function readWow64Command(api: Win32Api, handle: NativeHandle): ProcessCommand | null {
  const wowInformation = Buffer.alloc(8);
  const returned = [0];
  if (api.queryInformationProcess(handle, PROCESS_WOW64_INFORMATION_CLASS, wowInformation, 8, returned) !== 0) return null;
  const parametersPointer = readRemote(api, handle, wowInformation.readBigUInt64LE(0) + 0x10n, 4);
  if (!parametersPointer) return null;
  const parametersAddress = BigInt(parametersPointer.readUInt32LE(0));
  return {
    imagePath: readUnicodeString(api, handle, parametersAddress + 0x38n, 4, 4),
    commandLine: readUnicodeString(api, handle, parametersAddress + 0x40n, 4, 4),
  };
}

/** Expand an 8.3 path (`C:\\Users\\RUNNER~1`) to its long form; others pass through. */
function longPath(api: Win32Api, directory: string): string {
  if (!directory.includes('~')) return directory;
  const buffer = Buffer.alloc(MAX_PATH_BYTES + 2);
  const characters = api.getLongPathName(directory, buffer, MAX_PATH_BYTES / 2);
  if (characters === 0 || characters > MAX_PATH_BYTES / 2) return directory;
  return buffer.toString('utf16le', 0, characters * 2);
}

/**
 * `PROCESS_MEMORY_COUNTERS_EX` on a 64-bit process (x64 and arm64, the builds
 * Kangentic ships): two DWORDs, then nine SIZE_Ts, `PrivateUsage` the last.
 * `PrivateUsage` is the process's commit charge, what the low-memory census
 * sums (`memory-census.ts`).
 */
const PROCESS_MEMORY_COUNTERS_EX_BYTES = 80;
const PRIVATE_USAGE_OFFSET = 72;

/** The commit charge in bytes, read on a handle that holds `PROCESS_VM_READ`, or null when the call fails. */
function readPrivateUsage(api: Win32Api, handle: NativeHandle): number | null {
  const counters = Buffer.alloc(PROCESS_MEMORY_COUNTERS_EX_BYTES);
  counters.writeUInt32LE(PROCESS_MEMORY_COUNTERS_EX_BYTES, 0);
  if (!api.getProcessMemoryInfo(handle, counters, PROCESS_MEMORY_COUNTERS_EX_BYTES)) return null;
  return Number(counters.readBigUInt64LE(PRIVATE_USAGE_OFFSET));
}

interface TagAndDirectoryRead {
  tagValue: string | null;
  workingDirectory: string | null;
  readable: boolean;
  /** Only when asked for (`readCommit`): the commit charge, or null when it could not be read. */
  commitBytes?: number | null;
}

function readTagAndDirectory(api: Win32Api, pid: number, readCommit = false): TagAndDirectoryRead {
  const handle = api.openProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, 0, pid);
  const unmeasured = readCommit ? { commitBytes: null } : {};
  if (isNullHandle(api, handle)) return { tagValue: null, workingDirectory: null, readable: false, ...unmeasured };
  try {
    const commit = readCommit ? { commitBytes: readPrivateUsage(api, handle) } : {};
    const isWow64 = [0];
    api.isWow64Process(handle, isWow64);
    const parameters = isWow64[0] ? (readWow64Parameters(api, handle) ?? readNativeParameters(api, handle)) : readNativeParameters(api, handle);
    const workingDirectory = parameters?.workingDirectory ? longPath(api, parameters.workingDirectory) : null;
    if (!parameters?.environment) return { tagValue: null, workingDirectory, readable: false, ...commit };
    return { tagValue: findTagInWindowsEnvironment(parameters.environment), workingDirectory, readable: true, ...commit };
  } finally {
    api.closeHandle(handle);
  }
}

function filetimeToEpochMs(filetime: bigint): number {
  return Number((filetime - FILETIME_UNIX_EPOCH_TICKS) / 10000n);
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function sharedWin32Api(): Promise<Win32Api> {
  apiPromise ??= loadWin32Api();
  return apiPromise;
}

/** One process as Toolhelp lists it: pid, parent pid, and image file name (`node.exe`). */
export interface Win32ProcessRow {
  pid: number;
  ppid: number;
  image: string;
}

/** Every process in a Toolhelp snapshot, or [] when the snapshot fails (it can, under heavy process churn). */
async function enumerateProcesses(api: Win32Api): Promise<Win32ProcessRow[]> {
  const snapshot = await api.createSnapshot(TH32CS_SNAPPROCESS, 0);
  if (isNullHandle(api, snapshot)) return [];
  const rows: Win32ProcessRow[] = [];
  try {
    const entry: ProcessEntry = { dwSize: api.processEntrySize };
    if (!api.processFirst(snapshot, entry)) return rows;
    do {
      rows.push({ pid: entry.th32ProcessID ?? 0, ppid: entry.th32ParentProcessID ?? 0, image: entry.szExeFile ?? '' });
      entry.dwSize = api.processEntrySize;
      if (rows.length % (YIELD_EVERY_PROCESSES * 4) === 0) await yieldToEventLoop();
    } while (api.processNext(snapshot, entry));
  } finally {
    api.closeHandle(snapshot);
  }
  return rows;
}

/**
 * Every process on the machine as pid, parent pid and image name, with no
 * handle opened on any of them. Rejects when koffi cannot load. Measured on
 * 410 processes: 8 ms, against 140 ms (median of 10) for the warm
 * `Get-CimInstance Win32_Process` query this replaced in the watcher, with
 * the same pids, parents and names.
 */
export async function listWin32Processes(loadApi: () => Promise<Win32Api> = sharedWin32Api): Promise<Win32ProcessRow[]> {
  return enumerateProcesses(await loadApi());
}

/**
 * The calls the dead-shell orphan stop (`host/dead-root-orphans.ts`) makes,
 * over the same Toolhelp listing and handle reads the reap uses. It reads a
 * creation time and an owner, never an environment, a command line or a
 * working directory, and opens a process only in the caller's own Windows
 * session and owned by the caller's user. A terminate re-checks the creation
 * time on the handle it terminates through, as the reap's kill does.
 *
 * `pinRoot` keeps a limited handle on a PTY root the host just started, so its
 * pid cannot be reused until the host handles its exit. It accepts only the
 * caller's own child (the parent pid read on the handle itself) created no
 * earlier than the clock read before the spawn. Measured on Windows 11 build
 * 26200 with node-pty: a ConPTY shell's parent is the process that spawned it,
 * and it is created 28 to 127 ms after that clock reading.
 */
export async function loadWin32OrphanApi(loadApi: () => Promise<Win32Api> = sharedWin32Api): Promise<DeadRootOrphanApi> {
  const api = await loadApi();
  const ownSession = [0];
  if (api.processIdToSessionId(process.pid, ownSession) === 0) {
    throw new Error('the Windows reader could not read its own session');
  }
  const ownSid = readTokenUserSid(api, api.getCurrentProcess());
  if (ownSid === null) throw new Error('the Windows reader could not read its own user');

  return {
    listProcesses: () => enumerateProcesses(api),
    identityOf: (pid) => {
      if (pid <= 4) return null;
      const sessionId = [0];
      if (api.processIdToSessionId(pid, sessionId) === 0 || sessionId[0] !== ownSession[0]) return null;
      const handle = api.openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
      if (isNullHandle(api, handle)) return null;
      try {
        const creation = readCreationTime(api, handle);
        const sid = readTokenUserSid(api, handle);
        if (creation === null || sid === null || !sid.equals(ownSid)) return null;
        return { startKey: creation.toString(), startedAtMs: filetimeToEpochMs(creation) };
      } finally {
        api.closeHandle(handle);
      }
    },
    terminate: (target) => {
      if (!target.startKey) return false;
      const handle = api.openProcess(PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, 0, target.pid);
      if (isNullHandle(api, handle)) return false;
      try {
        const creation = readCreationTime(api, handle);
        if (creation === null || creation.toString() !== target.startKey) return false;
        return api.terminateProcess(handle, 1) !== 0;
      } finally {
        api.closeHandle(handle);
      }
    },
    pinRoot: (pid, notBeforeMs) => {
      if (pid <= 4) return null;
      const handle = api.openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
      if (isNullHandle(api, handle)) return null;
      let kept = false;
      try {
        const creation = readCreationTime(api, handle);
        if (creation === null || readParentPid(api, handle) !== process.pid) return null;
        const startedAtMs = filetimeToEpochMs(creation);
        if (startedAtMs < notBeforeMs) return null;
        kept = true;
        let released = false;
        return {
          startedAtMs,
          readExitedAtMs: () => {
            if (released) return null;
            const exit = readExitTime(api, handle);
            return exit === null ? null : filetimeToEpochMs(exit);
          },
          release: () => {
            if (released) return;
            released = true;
            api.closeHandle(handle);
          },
        };
      } finally {
        if (!kept) api.closeHandle(handle);
      }
    },
  };
}

function tcpStateOf(state: number): SocketRow['state'] {
  if (state === MIB_TCP_STATE_LISTEN) return 'listen';
  if (state === MIB_TCP_STATE_ESTAB) return 'established';
  return 'other';
}

/**
 * Rows of a `MIB_TCPTABLE_OWNER_PID` (`ipv4`) or `MIB_TCP6TABLE_OWNER_PID`
 * (`ipv6`): a 4-byte count, then fixed-size rows. Each port sits in the low
 * 16 bits of its DWORD in network order, so it reads big-endian from the
 * DWORD's first two bytes. Exported for fixture tests.
 */
export function parseTcpOwnerPidTable(table: Buffer, family: 'ipv4' | 'ipv6'): SocketRow[] {
  if (table.length < 4) return [];
  const count = table.readUInt32LE(0);
  const rowBytes = family === 'ipv4' ? TCP4_ROW_BYTES : TCP6_ROW_BYTES;
  const rows: SocketRow[] = [];
  for (let index = 0; index < count; index += 1) {
    const offset = 4 + index * rowBytes;
    if (offset + rowBytes > table.length) break;
    if (family === 'ipv4') {
      rows.push({
        state: tcpStateOf(table.readUInt32LE(offset)),
        localAddress: ipv4FromBytes(table, offset + 4),
        localPort: table.readUInt16BE(offset + 8),
        remoteAddress: ipv4FromBytes(table, offset + 12),
        remotePort: table.readUInt16BE(offset + 16),
        ownerPids: [table.readUInt32LE(offset + 20)],
      });
    } else {
      rows.push({
        state: tcpStateOf(table.readUInt32LE(offset + 48)),
        localAddress: ipv6FromBytes(table, offset),
        localPort: table.readUInt16BE(offset + 20),
        remoteAddress: ipv6FromBytes(table, offset + 24),
        remotePort: table.readUInt16BE(offset + 44),
        ownerPids: [table.readUInt32LE(offset + 52)],
      });
    }
  }
  return rows;
}

/** One family's TCP table, sized as the call asks. Throws when the call fails or the table keeps outgrowing its buffer. */
function readTcpTable(api: Win32Api, family: 'ipv4' | 'ipv6'): SocketRow[] {
  const size = [INITIAL_TCP_TABLE_BYTES];
  for (let attempt = 0; attempt < TCP_TABLE_ATTEMPTS; attempt += 1) {
    // Room for rows that arrive between the sizing call and this one.
    const table = Buffer.alloc(size[0] + 4096);
    size[0] = table.length;
    const status = api.getExtendedTcpTable(table, size, 0, family === 'ipv4' ? AF_INET : AF_INET6, TCP_TABLE_OWNER_PID_ALL, 0);
    if (status === NO_ERROR) return parseTcpOwnerPidTable(table, family);
    if (status !== ERROR_INSUFFICIENT_BUFFER) throw new Error(`GetExtendedTcpTable failed with ${status}`);
  }
  throw new Error('GetExtendedTcpTable outgrew its buffer');
}

export class Win32TaggedProcessReader implements TaggedProcessReader {
  private readonly loadApi: () => Promise<Win32Api>;
  /** The last listing `isRunning` took, never an empty one (see `RUNNING_CHECK_LISTING_REUSE_MS`). */
  private runningCheckListing: { rows: Win32ProcessRow[]; takenAtMs: number } | null = null;

  constructor(loadApi?: () => Promise<Win32Api>) {
    this.loadApi = loadApi ?? sharedWin32Api;
  }

  async ready(): Promise<void> {
    await this.loadApi();
  }

  async scan(options: ProcessScanOptions = {}): Promise<ProcessScan> {
    const readCommit = options.readCommit === true;
    const api = await this.loadApi();
    // Both gates below need the caller's own session and user. Without the
    // session every process would be compared against session 0, where
    // services run; without the user no process could be read. Either way the
    // scan would see nothing and look clean, so it fails instead, and the reap
    // reports it rather than quietly stopping nothing.
    const ownSession = [0];
    if (api.processIdToSessionId(process.pid, ownSession) === 0) {
      throw new Error('the Windows reader could not read its own session');
    }
    const ownSid = readTokenUserSid(api, api.getCurrentProcess());
    if (ownSid === null) throw new Error('the Windows reader could not read its own user');

    const rows = await enumerateProcesses(api);
    // Synchronous native calls on the host's terminal thread, so each is a
    // labelled span: the lag report names the reap step a stall came from.
    const windowPids = timeSyncWork('reap:visible-windows', () => userVisibleWindowPids(api.visibleWindows()));
    const processes: ScannedProcess[] = [];
    let unreadableCount = 0;
    // Each run of reads between two yields holds the thread as one block.
    let batchStartedAt = performance.now();
    for (let index = 0; index < rows.length; index += 1) {
      if (index > 0 && index % YIELD_EVERY_PROCESSES === 0) {
        recordSyncSpan('reap:read-processes', performance.now() - batchStartedAt);
        await yieldToEventLoop();
        batchStartedAt = performance.now();
      }
      const row = rows[index];
      const scanned: ScannedProcess = { pid: row.pid, ppid: row.ppid, startKey: '', startedAtMs: null, tagValue: null };
      if (CONSOLE_HOST_IMAGES.has(row.image.toLowerCase())) scanned.role = 'console-host';
      processes.push(scanned);
      if (row.pid <= 4) continue;
      // The session check needs no handle, so a process in another Windows
      // session (services, lsass, other users) is never opened at all. It
      // stays in the table with an unknown start key, which the kill refuses
      // and the protection walk treats permissively, so nothing is lost.
      const sessionId = [0];
      if (api.processIdToSessionId(row.pid, sessionId) === 0 || sessionId[0] !== ownSession[0]) continue;
      const limited = api.openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, row.pid);
      if (isNullHandle(api, limited)) continue;
      let sameUser: boolean;
      let exited: boolean;
      try {
        const creation = readCreationTime(api, limited);
        if (creation !== null) {
          scanned.startKey = creation.toString();
          scanned.startedAtMs = filetimeToEpochMs(creation);
        }
        exited = hasExited(api, limited);
        const sid = readTokenUserSid(api, limited);
        sameUser = sid !== null && sid.equals(ownSid);
      } finally {
        api.closeHandle(limited);
      }
      // Still terminating: its memory is going, so there is nothing to read,
      // and it is not an unreadable environment either (`ScannedProcess.exited`).
      if (exited) {
        scanned.exited = true;
        continue;
      }
      if (!sameUser) continue;
      const { tagValue, workingDirectory, readable, commitBytes } = readTagAndDirectory(api, row.pid, readCommit);
      if (!readable) {
        unreadableCount += 1;
        scanned.environmentUnreadable = true;
      }
      scanned.tagValue = tagValue;
      scanned.workingDirectory = workingDirectory;
      if (commitBytes !== undefined) scanned.commitBytes = commitBytes;
    }
    recordSyncSpan('reap:read-processes', performance.now() - batchStartedAt);
    // A window makes a visible app only of a tagged process or one below it,
    // as on Linux and macOS, never of an ancestor: Windows Terminal owns a real
    // window and every tab's shell is its child, so reading it would protect
    // everything a tab runs. The walk follows raw parent links, so a reused pid
    // can only add a process here, which adds protection and removes none.
    for (const scanned of seedsAndDescendants(processes, (candidate) => candidate.tagValue !== null && candidate.tagValue !== '')) {
      if (windowPids.has(scanned.pid)) scanned.role = 'visible-app';
    }
    return { processes, unreadableCount };
  }

  async kill(target: ScannedProcess, strength: KillStrength): Promise<boolean> {
    // Windows has no polite signal for a windowless process: both strengths
    // terminate, which is what `taskkill /F` did before this reader existed.
    void strength;
    if (!target.startKey) return false;
    const api = await this.loadApi();
    const handle = api.openProcess(PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, 0, target.pid);
    if (isNullHandle(api, handle)) return false;
    try {
      const creation = readCreationTime(api, handle);
      if (creation === null || creation.toString() !== target.startKey) return false;
      // Exit code 1, as `taskkill /F`: a 0 would close a Windows Terminal tab
      // (measured), but a reaped `a` in `cmd /c "a && b"` would then start `b`
      // before its own kill landed, since a reap terminates a tree at once.
      return api.terminateProcess(handle, 1) !== 0;
    } finally {
      api.closeHandle(handle);
    }
  }

  /**
   * A reported process is one this reader opened in the caller's own session,
   * and a process never changes session, so a pid in another session now
   * names a different process. One that will not open is gone only if the
   * listing no longer has its pid; still listed, it may just refuse the open,
   * so the answer is unknown.
   */
  async isRunning(target: Pick<ScannedProcess, 'pid' | 'startKey'>): Promise<boolean | null> {
    if (!target.startKey || target.pid <= 4) return null;
    let api: Win32Api;
    try {
      api = await this.loadApi();
    } catch {
      // report-ok: without the API the answer is unknown, which changes no row in the
      // leftover list. The reap that listed the process reports a failed load.
      return null;
    }
    try {
      const ownSession = [0];
      const targetSession = [0];
      const sessionsRead = api.processIdToSessionId(process.pid, ownSession) !== 0
        && api.processIdToSessionId(target.pid, targetSession) !== 0;
      if (sessionsRead && targetSession[0] !== ownSession[0]) return false;
      const handle = sessionsRead ? api.openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, target.pid) : null;
      if (handle === null || isNullHandle(api, handle)) {
        const rows = await this.listingForRunningCheck(api);
        if (rows.length === 0) return null;
        return rows.some((row) => row.pid === target.pid) ? null : false;
      }
      try {
        const creation = readCreationTime(api, handle);
        if (creation === null) return null;
        if (creation.toString() !== target.startKey) return false;
        // An exited process stays openable, creation time and all, while any
        // other handle to it is open (its parent's, Windows Terminal's).
        const exitCode = exitCodeOf(api, handle);
        if (exitCode === null) return null;
        return exitCode === STILL_ACTIVE;
      } finally {
        api.closeHandle(handle);
      }
    } catch {
      // report-ok: a read that failed answers unknown, which changes no row in the
      // leftover list.
      return null;
    }
  }

  /**
   * A process listing for `isRunning`, reused for `RUNNING_CHECK_LISTING_REUSE_MS`.
   * A reused one is still evidence: the process was reported before it was
   * taken, so a pid it lacks has ended, and a pid it lists answers unknown
   * anyway. An empty listing is a failed one and is never kept.
   */
  private async listingForRunningCheck(api: Win32Api): Promise<Win32ProcessRow[]> {
    const kept = this.runningCheckListing;
    if (kept && Date.now() - kept.takenAtMs < RUNNING_CHECK_LISTING_REUSE_MS) return kept.rows;
    const rows = await enumerateProcesses(api);
    this.runningCheckListing = rows.length > 0 ? { rows, takenAtMs: Date.now() } : null;
    return rows;
  }

  async describe(targets: readonly ScannedProcess[]): Promise<Map<number, string>> {
    const labels = new Map<number, string>();
    let api: Win32Api;
    try {
      api = await this.loadApi();
    } catch {
      // report-ok: the scan that found these targets loaded the same API first, and a
      // reap whose load fails answers reader_load. No label lists a process as unnamed.
      return labels;
    }
    for (let index = 0; index < targets.length; index += 1) {
      // A native image's label needs no file check, so a run of them is
      // synchronous PEB reads back to back. The census labels every
      // earlier-session process, which can be a hundred.
      if (index > 0 && index % YIELD_EVERY_PROCESSES === 0) await yieldToEventLoop();
      const target = targets[index];
      // A tag is read only from a same-user process in this session, so a
      // tagged target is one `scan` already cleared for PROCESS_VM_READ. A
      // start key alone is not: scan sets it before the user check.
      if (!target.startKey || target.tagValue === null) continue;
      const handle = api.openProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, 0, target.pid);
      if (isNullHandle(api, handle)) continue;
      try {
        const creation = readCreationTime(api, handle);
        if (creation === null || creation.toString() !== target.startKey) continue;
        const isWow64 = [0];
        api.isWow64Process(handle, isWow64);
        const command = isWow64[0] ? (readWow64Command(api, handle) ?? readNativeCommand(api, handle)) : readNativeCommand(api, handle);
        if (!command?.commandLine) continue;
        const workingDirectory = target.workingDirectory ?? null;
        labels.set(target.pid, await labelProcess({
          executablePath: command.imagePath,
          argv: splitWindowsCommandLine(command.commandLine),
          isFile: (candidate) => isFileFrom(workingDirectory, candidate),
        }));
      } catch {
        /* report-ok: the process went mid-read, so it gets the unnamed label. */
      } finally {
        api.closeHandle(handle);
      }
    }
    return labels;
  }

  async connections(listeners: readonly ScannedProcess[], clients: readonly ScannedProcess[]): Promise<LocalConnectionRead> {
    const api = await this.loadApi();
    let rows: SocketRow[];
    try {
      // The whole table, one call per family: it names every socket's owner,
      // so there is nothing to narrow by reading fewer processes.
      rows = timeSyncWork('reap:tcp-table', () => [...readTcpTable(api, 'ipv4'), ...readTcpTable(api, 'ipv6')]);
    } catch (error) {
      throw new ScanStepError('connection_list', error instanceof Error ? error.message : String(error));
    }
    const listenerPids = new Set(listeners.map((scanned) => scanned.pid));
    return {
      pairs: pairLocalConnections(rows, listenerPids, new Set(clients.map((scanned) => scanned.pid))),
      listeningPids: listeningPidsOf(rows, listenerPids),
    };
  }
}
