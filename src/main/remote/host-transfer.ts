/**
 * Bytes to and from a host, for what crosses between the two computers whole: a file an agent attaches, a
 * screenshot it asked for, a task's attachments before its agent starts (#913).
 *
 * The helper has no binary file job. `readFile` decodes text and answers in one frame, and `writeFileRaw` decodes
 * too. So this runs `sh` scripts through `runCommand`, as `HostGit` does, rather than adding a helper method: a new
 * link rejoins whatever program is already running on the host, which can be older than the app, and `runCommand`
 * is there on every one of them. A new method would need its `HELPER_METHOD_SINCE` entry and these scripts as an
 * older program's fallback anyway. One script reads or writes one chunk as base64, small enough that a request or a reply stays
 * inside a frame's 256 KiB, and every value is an argument, never shell text.
 *
 * `runCommand` does not hold its arguments beneath the user's home the way the helper's file jobs do, so the
 * scripts do. A path outside the home, and a symlink, are refused before anything is read or made.
 *
 * A write lands beside the target and is renamed in once whole, so a reader never sees half a file. A failed ask is
 * an error, never "absent".
 *
 * Imports nothing of electron.
 */

import { open } from 'node:fs/promises';
import { RefusalError } from '../../shared/error-reporting/refusal';
import type { HostCommandRequest, HostCommandResult } from './protocol/messages';
import type { RemoteHostService } from './remote-host-service';

/** What one reply or request carries. As base64 this leaves room in a frame's 256 KiB for its envelope. */
const CHUNK_BYTES = 144 * 1024;
const CHUNK_TIMEOUT_MS = 30_000;
const LINE_PREFIX = 'KG:';

/** Why a transfer did not start, for a tool's message or a prompt's note. */
export const HOST_NOT_AVAILABLE = 'this project\'s host is not available';

export interface HostCommandAccess {
  runCommand(request: HostCommandRequest): Promise<HostCommandResult>;
}

/** What a tool may ask of a project's host. Every call is one ask, and a failed ask rejects. */
export interface HostAccess extends HostCommandAccess {
  hostId: string;
  pathPresence(paths: string[]): Promise<Array<'present' | 'absent'>>;
  removeFiles(paths: string[]): Promise<{ removed: number; conflicts?: string[] }>;
  listeningPorts(): Promise<number[]>;
}

let hostAccessLookup: ((hostId: string) => HostAccess | null) | null = null;

/** Set once at startup, as the other remote resolvers are, so a caller holding only a host id needs no new dependency. */
export function setHostAccessLookup(lookup: ((hostId: string) => HostAccess | null) | null): void {
  hostAccessLookup = lookup;
}

/** What may be asked of a host, or null before the SSH feature has started. */
export function hostAccessFor(hostId: string): HostAccess | null {
  return hostAccessLookup?.(hostId) ?? null;
}

/** The asks above bound to one host. */
export function hostAccessOf(
  service: Pick<RemoteHostService, 'runCommand' | 'pathPresence' | 'removeFiles' | 'listeningPorts'>,
  hostId: string,
): HostAccess {
  return {
    hostId,
    runCommand: (request) => service.runCommand(hostId, request),
    pathPresence: (paths) => service.pathPresence(hostId, paths),
    removeFiles: (paths) => service.removeFiles(hostId, paths),
    listeningPorts: () => service.listeningPorts(hostId),
  };
}

/** A transfer the host refused or could not finish. Its message is written for the agent or the run log to read. */
export class HostTransferError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'HostTransferError';
  }
}

export type HostFileRead =
  | { kind: 'bytes'; bytes: Buffer }
  | { kind: 'too-large'; size: number }
  | { kind: 'missing' };

/**
 * Sets `$home` to the real path of the user's home. `inside_home <folder>` passes only when the real path of the
 * folder lies beneath it. The real paths, so a host whose `/home` is itself a link still passes, and a symlinked
 * folder that leads out of the home does not.
 */
const HOME_CHECK = `
home=$(cd "$HOME" 2>/dev/null && pwd -P) || { echo KG:error:no-home; exit 3; }
inside_home() {
  real=$(cd "$1/" 2>/dev/null && pwd -P) || return 1
  case "$real/" in "$home"/*) return 0 ;; *) return 1 ;; esac
}`.trim();

/** The home check, for a script that takes one path as `$1` and refuses it unless it is absolute. */
const GUARD = `
case "$1" in /*) ;; *) echo KG:refused; exit 0 ;; esac
${HOME_CHECK}`.trim();

/**
 * For a caller that holds a path to one folder, not just to the home. With `$within` set and there, `inside_within
 * <folder>` passes only when the folder's real path is that folder's, or beneath it, so a link inside it leads nowhere
 * else. A folder not made yet holds no links, and the home check stands alone.
 *
 * `$within` itself may be reached through a link only when its real path still ends in its own last two names
 * (`.kangentic/artifacts`), the rule the artifact folder script holds a list or a delete to. Without it a save wrote
 * through an artifacts folder linked elsewhere in the home, and only the list after it refused.
 */
const WITHIN_CHECK = `
inside_within() {
  [ -n "$within" ] && [ -d "$within/" ] || return 0
  top=$(cd "$within/" 2>/dev/null && pwd -P) || return 1
  tail=\${within#"\${within%/*/*}"/}
  case "$top" in */"$tail") ;; *) return 1 ;; esac
  real=$(cd "$1/" 2>/dev/null && pwd -P) || return 1
  case "$real/" in "$top"/*) return 0 ;; *) return 1 ;; esac
}`.trim();

/**
 * Makes `$target`'s folder, checked before and after. Whether `$within` is there is read once, ahead of the probe:
 * another file of the same save may make it at any point after, and a probe that stopped above it then would read as
 * a link that leads out. The check after `mkdir` always runs.
 */
const MAKE_PARENT = `
parent=\${target%/*}
held=
{ [ -n "$within" ] && [ -d "$within/" ]; } && held=1
probe=$parent
while [ -n "$probe" ] && [ ! -d "$probe/" ]; do probe=\${probe%/*}; done
inside_home "$probe" || { echo KG:refused; exit 0; }
[ -z "$held" ] || inside_within "$probe" || { echo KG:refused; exit 0; }
{ [ -L "$target" ] || [ -d "$target" ]; } && { echo KG:refused; exit 0; }
mkdir -p "$parent" || { echo KG:error:no-folder; exit 3; }
inside_home "$parent" || { echo KG:refused; exit 0; }
inside_within "$parent" || { echo KG:refused; exit 0; }`.trim();

/** Arguments are `path offset length max [within]`. A file past `max` is reported, never read. */
const READ_SCRIPT = `
${GUARD}
${WITHIN_CHECK}
file=$1; offset=$2; length=$3; max=$4; within=$5
case "$offset$length$max" in ''|*[!0-9]*) echo KG:error:bad-number; exit 3 ;; esac
parent=\${file%/*}
[ -d "$parent/" ] || { echo KG:missing; exit 0; }
inside_home "$parent" || { echo KG:refused; exit 0; }
inside_within "$parent" || { echo KG:refused; exit 0; }
[ -L "$file" ] && { echo KG:refused; exit 0; }
[ -f "$file" ] || { echo KG:missing; exit 0; }
size=$(wc -c <"$file" | tr -d ' ')
echo "KG:size:$size"
if [ "$size" -gt "$max" ]; then echo KG:toobig; exit 0; fi
echo "KG:out:$(tail -c +$((offset + 1)) "$file" | head -c "$length" | base64 | tr -d '\\n')"
`.trim();

/**
 * Arguments are `path id step size [within]`, and a `write` step's chunk is on stdin as base64. The first chunk starts the
 * staging file, each later one adds to it, and `finish` renames it in only when it holds exactly `size` bytes.
 * A path with a `.` or `..` in it is refused first: `mkdir -p` walks a `..` that follows a folder it just made, which
 * no check of the folders already there can see. Then the deepest folder that exists is checked before any is made,
 * so `mkdir` cannot be led outside the home.
 */
const WRITE_SCRIPT = `
${GUARD}
${WITHIN_CHECK}
target=$1; id=$2; step=$3; size=$4; within=$5
case "$id" in ''|*[!0-9a-z]*) echo KG:error:bad-id; exit 3 ;; esac
case "$size" in ''|*[!0-9]*) echo KG:error:bad-number; exit 3 ;; esac
case "$target/" in */../*|*/./*) echo KG:refused; exit 0 ;; esac
${MAKE_PARENT}
staging="$target.$id.tmp"
case "$step" in
  first) rm -f "$staging"; base64 -d >"$staging" || { rm -f "$staging"; echo KG:error:write; exit 3; } ;;
  more) base64 -d >>"$staging" || { rm -f "$staging"; echo KG:error:write; exit 3; } ;;
  finish)
    written=$(wc -c <"$staging" | tr -d ' ')
    if [ "$written" != "$size" ]; then rm -f "$staging"; echo KG:error:short; exit 3; fi
    mv -f "$staging" "$target" || { rm -f "$staging"; echo KG:error:rename; exit 3; }
    ;;
  abort) rm -f "$staging" ;;
  *) echo KG:error:bad-step; exit 3 ;;
esac
echo KG:ok
`.trim();

/**
 * Arguments are the paths. One `KG:size:<position>:<bytes>` line each, in order, with `-` for what is no plain file
 * beneath the home, so a size says nothing about a file a read would refuse.
 */
const SIZES_SCRIPT = `
${HOME_CHECK}
position=0
for file; do
  position=$((position + 1))
  case "$file" in /*) ;; *) echo "KG:size:$position:-"; continue ;; esac
  if [ -f "$file" ] && [ ! -L "$file" ] && inside_home "\${file%/*}"; then echo "KG:size:$position:$(wc -c <"$file" | tr -d ' ')"; else echo "KG:size:$position:-"; fi
done
`.trim();

function scriptRequest(script: string, args: readonly string[], stdin?: string): HostCommandRequest {
  return { file: 'sh', args: ['-c', script, 'kangentic-transfer', ...args], timeoutMs: CHUNK_TIMEOUT_MS, ...(stdin === undefined ? {} : { stdin }) };
}

/** One script's `KG:` lines. A host that could not be asked, or a script that failed, throws. */
async function ask(access: HostCommandAccess, request: HostCommandRequest, what: string): Promise<string[]> {
  let result: HostCommandResult;
  try {
    result = await access.runCommand(request);
  } catch (error) {
    throw new HostTransferError(`The host could not be reached to ${what}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  if (result.error) throw new HostTransferError(`The host could not ${what}: ${result.error}`);
  if (result.timedOut) throw new HostTransferError(`The host took too long to ${what}.`);
  const lines = result.stdout.split('\n').map((line) => line.trim()).filter((line) => line.startsWith(LINE_PREFIX)).map((line) => line.slice(LINE_PREFIX.length));
  const failure = lines.find((line) => line.startsWith('error:'));
  if (failure) throw new HostTransferError(`The host could not ${what}: ${failure.slice('error:'.length)}.`);
  if (result.code !== 0) throw new HostTransferError(result.stderr.trim() || `The host could not ${what}: its shell exited with ${String(result.code)}.`);
  return lines;
}

function refusal(hostPath: string, within?: string): HostTransferError {
  if (within) return new HostTransferError(`The host refused ${hostPath}: it is not a plain file inside ${within}, so Kangentic did not touch it.`);
  return new HostTransferError(`${hostPath} is not a plain file beneath this host's home folder, so Kangentic did not touch it. Copy it into your working folder and use that path.`);
}

function lineValue(lines: readonly string[], key: string): string | null {
  const found = lines.find((line) => line.startsWith(`${key}:`));
  return found === undefined ? null : found.slice(key.length + 1);
}

/**
 * A file on the host, whole. Past `maxBytes` it is reported and not read. A file that changes size while it is
 * read fails: a transfer is never part of one version and part of another. `within` is a host folder a link may
 * not lead the path out of.
 */
export async function readHostBytes(access: HostCommandAccess, hostPath: string, maxBytes: number, within?: string): Promise<HostFileRead> {
  const what = `read ${hostPath}`;
  const bound = within === undefined ? [] : [within];
  const chunks: Buffer[] = [];
  let received = 0;
  let expected: number | null = null;
  for (;;) {
    const lines = await ask(access, scriptRequest(READ_SCRIPT, [hostPath, String(received), String(CHUNK_BYTES), String(maxBytes), ...bound]), what);
    if (lines.includes('refused')) throw refusal(hostPath, within);
    if (lines.includes('missing')) return { kind: 'missing' };
    const sizeText = lineValue(lines, 'size');
    if (sizeText === null || !/^\d+$/.test(sizeText)) throw new HostTransferError(`The host did not say how large ${hostPath} is.`);
    const size = Number(sizeText);
    if (lines.includes('toobig')) return { kind: 'too-large', size };
    if (expected !== null && size !== expected) throw new HostTransferError(`${hostPath} changed while it was being read.`);
    expected = size;
    const chunk = Buffer.from(lineValue(lines, 'out') ?? '', 'base64');
    chunks.push(chunk);
    received += chunk.length;
    if (received >= size) break;
    if (chunk.length === 0) throw new HostTransferError(`The host sent less of ${hostPath} than it said it held.`);
  }
  if (received !== expected) throw new HostTransferError(`The host sent less of ${hostPath} than it said it held.`);
  return { kind: 'bytes', bytes: Buffer.concat(chunks, received) };
}

/** Each file's size on the host, in the order asked, or null for what is not there. One ask for all of them. */
export async function hostFileSizes(access: HostCommandAccess, hostPaths: readonly string[]): Promise<Array<number | null>> {
  if (hostPaths.length === 0) return [];
  const lines = await ask(access, scriptRequest(SIZES_SCRIPT, hostPaths), 'check which files it holds');
  const answers = lines.filter((line) => line.startsWith('size:')).map((line) => line.slice('size:'.length).split(':'));
  if (answers.length !== hostPaths.length) throw new HostTransferError('The host answered about a different number of files than it was asked about.');
  return answers.map(([, size]) => (size !== undefined && /^\d+$/.test(size) ? Number(size) : null));
}

/** No limit, for a read that wants a span of a file of any size. The scripts compare it in the shell's own integers. */
const NO_SIZE_LIMIT = String(Number.MAX_SAFE_INTEGER);
/** How many chunk asks of one ranged read run at once. Each is its own round trip, so a span arrives about this much sooner. */
const RANGE_CONCURRENCY = 4;

export type HostRangeRead =
  | { kind: 'bytes'; size: number; bytes: Buffer }
  | { kind: 'missing' };

/**
 * Up to `length` bytes of a host file from `offset`, and the file's size, without reading the rest of it. A span
 * longer than one chunk is read as several asks, a few at a time. A file whose size changes between them fails, so a
 * span is never part of one version and part of another. `length` 0 asks only for the size.
 */
export async function readHostRange(access: HostCommandAccess, hostPath: string, offset: number, length: number, within?: string): Promise<HostRangeRead> {
  const what = `read ${hostPath}`;
  const bound = within === undefined ? [] : [within];
  const askChunk = async (chunkOffset: number, chunkLength: number): Promise<{ size: number; bytes: Buffer } | null> => {
    const lines = await ask(access, scriptRequest(READ_SCRIPT, [hostPath, String(chunkOffset), String(chunkLength), NO_SIZE_LIMIT, ...bound]), what);
    if (lines.includes('refused')) throw refusal(hostPath, within);
    if (lines.includes('missing')) return null;
    const sizeText = lineValue(lines, 'size');
    if (sizeText === null || !/^\d+$/.test(sizeText)) throw new HostTransferError(`The host did not say how large ${hostPath} is.`);
    return { size: Number(sizeText), bytes: Buffer.from(lineValue(lines, 'out') ?? '', 'base64') };
  };

  const first = await askChunk(offset, Math.min(length, CHUNK_BYTES));
  if (first === null) return { kind: 'missing' };
  const end = Math.min(offset + length, first.size);
  if (offset >= first.size || end <= offset + first.bytes.length) return { kind: 'bytes', size: first.size, bytes: first.bytes };

  const starts: number[] = [];
  for (let start = offset + first.bytes.length; start < end; start += CHUNK_BYTES) starts.push(start);
  const chunks: Buffer[] = new Array<Buffer>(starts.length);
  let next = 0;
  // Once one ask fails the read fails, so the other workers ask for nothing more.
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && next < starts.length) {
      const index = next;
      next += 1;
      const start = starts[index];
      try {
        const chunk = await askChunk(start, Math.min(CHUNK_BYTES, end - start));
        if (chunk === null || chunk.size !== first.size) throw new HostTransferError(`${hostPath} changed while it was being read.`);
        chunks[index] = chunk.bytes;
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(RANGE_CONCURRENCY, starts.length) }, worker));
  const bytes = Buffer.concat([first.bytes, ...chunks]);
  if (bytes.length !== end - offset) throw new HostTransferError(`The host sent less of ${hostPath} than it said it held.`);
  return { kind: 'bytes', size: first.size, bytes };
}

/**
 * Arguments are `source target id within`. Copies a plain file beneath the home to `target` on the same host, through
 * a staging file renamed in once whole, and reports what landed. The source is held to the home like any read, and
 * the target to `within` like any write, so a link leads neither one anywhere else. `cp -P` copies a link that
 * replaced the source after its check as a link, which every later read refuses.
 */
const COPY_SCRIPT = `
${GUARD}
${WITHIN_CHECK}
source=$1; target=$2; id=$3; within=$4
case "$target" in /*) ;; *) echo KG:refused; exit 0 ;; esac
case "$id" in ''|*[!0-9a-z]*) echo KG:error:bad-id; exit 3 ;; esac
case "$target/" in */../*|*/./*) echo KG:refused; exit 0 ;; esac
sparent=\${source%/*}
[ -d "$sparent/" ] || { echo KG:missing; exit 0; }
inside_home "$sparent" || { echo KG:refused; exit 0; }
[ -L "$source" ] && { echo KG:refused; exit 0; }
[ -f "$source" ] || { echo KG:missing; exit 0; }
${MAKE_PARENT}
staging="$target.$id.tmp"
cp -P "$source" "$staging" || { rm -f "$staging"; echo KG:error:copy; exit 3; }
mv -f "$staging" "$target" || { rm -f "$staging"; echo KG:error:rename; exit 3; }
echo "KG:size:$(wc -c <"$target" | tr -d ' ')"
echo KG:ok
`.trim();

/** How fast a copy on a host's own disk is assumed to run at worst, for its time bound. */
const HOST_COPY_BYTES_PER_SECOND = 20 * 1024 * 1024;

/**
 * Copy a file already on the host to another path on it, without either byte crossing the link. Returns the bytes
 * that landed. `within` is a host folder a link may not lead the target out of.
 */
export async function copyHostFile(access: HostCommandAccess, sourcePath: string, targetPath: string, sizeHint: number, within?: string): Promise<number> {
  const what = `copy ${sourcePath}`;
  const id = transferId();
  const request = scriptRequest(COPY_SCRIPT, [sourcePath, targetPath, id, within ?? '']);
  request.timeoutMs = CHUNK_TIMEOUT_MS + Math.ceil((sizeHint / HOST_COPY_BYTES_PER_SECOND) * 1000);
  const lines = await ask(access, request, what);
  if (lines.includes('refused')) throw refusal(sourcePath, within);
  if (lines.includes('missing')) throw new HostTransferError(`${sourcePath} is not on the host.`);
  const sizeText = lineValue(lines, 'size');
  if (!lines.includes('ok') || sizeText === null || !/^\d+$/.test(sizeText)) throw new HostTransferError(`The host did not finish when asked to ${what}.`);
  return Number(sizeText);
}

function transferId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** Where a write's chunks come from: a buffer in memory, or a file on this computer read a chunk at a time. */
type ChunkSource = (offset: number, length: number) => Promise<Buffer>;

/** After each chunk lands: the bytes written so far, and the file's size. */
type ChunkProgress = (sentBytes: number, totalBytes: number) => void;

/**
 * Write a file on the host, making its folders. Replaces a file already there, and leaves nothing behind on a failure.
 * `stop` ends it between chunks, which are the only points a caller can reach: one chunk's ask runs to its own bound.
 * A stop reads as running out of time, unless its reason is a `RefusalError` (a person's Cancel), which is thrown as
 * it is. `within` is a host folder a link may not lead the path out of.
 */
export async function writeHostBytes(access: HostCommandAccess, hostPath: string, bytes: Buffer, stop?: AbortSignal, within?: string): Promise<void> {
  await writeHostChunks(access, hostPath, bytes.length, async (offset, length) => bytes.subarray(offset, offset + length), stop, within);
}

/**
 * Write a file on this computer to the host, holding one chunk in memory at a time, so a file of any size crosses.
 * A local file that changes size while it is sent fails, like a host read does.
 */
export async function writeHostFileFrom(access: HostCommandAccess, hostPath: string, localPath: string, stop?: AbortSignal, within?: string, onProgress?: ChunkProgress): Promise<number> {
  const handle = await open(localPath, 'r');
  try {
    const size = (await handle.stat()).size;
    await writeHostChunks(access, hostPath, size, async (offset, length) => {
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      if (bytesRead !== length) throw new HostTransferError(`${localPath} changed while it was being sent.`);
      return buffer;
    }, stop, within, onProgress);
    return size;
  } finally {
    await handle.close();
  }
}

async function writeHostChunks(access: HostCommandAccess, hostPath: string, total: number, chunkAt: ChunkSource, stop?: AbortSignal, within?: string, onProgress?: ChunkProgress): Promise<void> {
  const what = `write ${hostPath}`;
  const bound = within === undefined ? [] : [within];
  const stopped = (): Error => (stop?.reason instanceof RefusalError ? stop.reason : new HostTransferError(`Copying ${hostPath} ran out of time.`));
  if (stop?.aborted) throw stopped();
  const id = transferId();
  const size = String(total);
  try {
    let sent = 0;
    do {
      if (stop?.aborted) throw stopped();
      const chunk = await chunkAt(sent, Math.min(CHUNK_BYTES, total - sent));
      const step = sent === 0 ? 'first' : 'more';
      const lines = await ask(access, scriptRequest(WRITE_SCRIPT, [hostPath, id, step, size, ...bound], chunk.toString('base64')), what);
      if (lines.includes('refused')) throw refusal(hostPath, within);
      sent += chunk.length;
      onProgress?.(sent, total);
    } while (sent < total);
    const lines = await ask(access, scriptRequest(WRITE_SCRIPT, [hostPath, id, 'finish', size, ...bound]), what);
    if (lines.includes('refused')) throw refusal(hostPath, within);
  } catch (error) {
    // The script removes its staging file when it fails. This covers a chunk that never reached it.
    // report-ok: the write's own error is thrown next. An abort the host never gets leaves a
    // staging file beside the target, which costs disk there.
    await access.runCommand(scriptRequest(WRITE_SCRIPT, [hostPath, id, 'abort', size, ...bound])).catch(() => undefined);
    throw error;
  }
}
