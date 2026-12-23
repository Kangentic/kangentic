/**
 * The artifact store's files on a remote project's host (#1370, [[ssh-remote]]).
 *
 * Bytes cross through `remote/host-transfer.ts`, which refuses a path outside
 * the host's home and a symlink, and here also one a link leads out of the
 * artifacts folder. The folder work the store also needs (list,
 * size, hash, rename, remove) is one fixed `sh` script run over `runCommand`, every
 * value an argument. The script refuses any path that is not strictly inside
 * the project's `.kangentic/artifacts` folder (or `.kangentic/drawings`, which a
 * task's delete clears, or `.kangentic/design-kit`), whose real path must itself lie
 * beneath the home, and refuses a `.` or `..` segment before it touches
 * anything. A host that cannot answer is an error, never an empty folder.
 */

import path from 'node:path';
import { ARTIFACTS_FOLDER } from '../../../shared/artifacts/local-artifacts';
import type { HostCommandRequest } from '../../remote/protocol/messages';
import { HostTransferError, copyHostFile, readHostBytes, readHostRange, writeHostBytes, writeHostFileFrom, type HostCommandAccess } from '../../remote/host-transfer';
import { DRAWINGS_FOLDER } from '../drawing-folder';
import { isInsideRoot, type ArtifactFs, type ArtifactDirEntry, type ArtifactFileHash } from './artifact-fs';
import { DESIGN_KIT_FOLDER } from './kit-folders';

const HOST_SCRIPT_TIMEOUT_MS = 60_000;

/**
 * Arguments: `op root path [path2]`. Prints `KG:` lines. `op` is one of
 * `list`, `size`, `hash`, `rename`, `remove`.
 */
const FOLDER_SCRIPT = `
op=$1; root=$2; target=$3; second=$4; realroot=
home=$(cd "$HOME" 2>/dev/null && pwd -P) || { echo KG:error:no-home; exit 3; }
case "$root" in /*) ;; *) echo KG:refused; exit 0 ;; esac
case "$root/" in */../*|*/./*) echo KG:refused; exit 0 ;; esac
check() {
  case "$1" in "$root"/*) ;; *) return 1 ;; esac
  case "$1/" in */../*|*/./*) return 1 ;; esac
  return 0
}
check "$target" || { echo KG:refused; exit 0; }
if [ -n "$second" ]; then check "$second" || { echo KG:refused; exit 0; }; fi
if [ -d "$root/" ]; then
  realroot=$(cd "$root/" && pwd -P) || { echo KG:error:no-root; exit 3; }
  case "$realroot/" in "$home"/*) ;; *) echo KG:refused; exit 0 ;; esac
  case "$realroot" in */.kangentic/${ARTIFACTS_FOLDER}|*/.kangentic/${DRAWINGS_FOLDER}|*/.kangentic/${DESIGN_KIT_FOLDER}) ;; *) echo KG:refused; exit 0 ;; esac
fi
parent_inside() {
  p=\${1%/*}
  while [ -n "$p" ] && [ ! -d "$p/" ]; do p=\${p%/*}; done
  [ -z "$p" ] && return 1
  real=$(cd "$p/" && pwd -P) || return 1
  # With the root in place, a link between it and the target must not lead out of it.
  if [ -n "$realroot" ]; then
    case "$real" in "$realroot"|"$realroot"/*) return 0 ;; *) return 1 ;; esac
  fi
  case "$real/" in "$home"/*) return 0 ;; *) return 1 ;; esac
}
parent_inside "$target" || { echo KG:refused; exit 0; }
case "$op" in
  list)
    [ -d "$target/" ] && [ ! -L "$target" ] || { echo KG:missing; exit 0; }
    for entry in "$target"/* "$target"/.[!.]* "$target"/..?*; do
      [ -e "$entry" ] || [ -L "$entry" ] || continue
      name=\${entry##*/}
      # printf, never echo: dash's echo reads a backslash in the name as an escape.
      if [ -d "$entry" ] && [ ! -L "$entry" ]; then printf 'KG:dir:%s\\n' "$name"; else printf 'KG:file:%s\\n' "$name"; fi
    done
    ;;
  size)
    if [ -d "$target/" ] && [ ! -L "$target" ]; then
      total=$(find "$target" -type f -exec sh -c 'for f; do wc -c < "$f"; done' sh {} + 2>/dev/null | awk '{ s += $1 } END { print s + 0 }')
      echo "KG:bytes:\${total:-0}"
    else
      echo KG:bytes:0
    fi
    ;;
  hash)
    [ -d "$target/" ] && [ ! -L "$target" ] || { echo KG:missing; exit 0; }
    # One line a file: size, SHA-256 (empty when it could not be read), path under the folder.
    find "$target" -type f -exec sh -c '
      base=$1; shift
      for f; do
        bytes=$(wc -c < "$f" 2>/dev/null) || continue
        sum=$(sha256sum < "$f" 2>/dev/null) || sum=
        printf "KG:hash:%s:%s:%s\\n" "$((bytes))" "\${sum%% *}" "\${f#"$base"/}"
      done
    ' sh "$target" {} + || { echo KG:error:hash; exit 3; }
    ;;
  rename)
    [ -n "$second" ] || { echo KG:error:no-target; exit 3; }
    parent_inside "$second" || { echo KG:refused; exit 0; }
    [ -e "$second" ] && { echo KG:error:exists; exit 3; }
    mkdir -p "\${second%/*}" || { echo KG:error:no-folder; exit 3; }
    mv "$target" "$second" || { echo KG:error:rename; exit 3; }
    ;;
  remove)
    rm -rf -- "$target" || { echo KG:error:remove; exit 3; }
    ;;
  *) echo KG:error:bad-op; exit 3 ;;
esac
echo KG:ok
`.trim();

const LINE_PREFIX = 'KG:';

export interface HostScriptOutcome {
  /** Each `KG:` line with the prefix taken off, nothing else trimmed: a file name may end in a space. */
  lines: string[];
  code: number | null;
  stderr: string;
}

/**
 * Run one of the artifact scripts on the host and read its `KG:` lines. A host
 * that cannot be reached, fails to run the shell, or runs out of time is a
 * `HostTransferError`; reading the lines is the caller's.
 */
export async function runHostScript(access: HostCommandAccess, script: string, scriptName: string, args: string[], what: string): Promise<HostScriptOutcome> {
  const request: HostCommandRequest = { file: 'sh', args: ['-c', script, scriptName, ...args], timeoutMs: HOST_SCRIPT_TIMEOUT_MS };
  let result;
  try {
    result = await access.runCommand(request);
  } catch (error) {
    throw new HostTransferError(`The host could not be reached to ${what}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  if (result.error) throw new HostTransferError(`The host could not ${what}: ${result.error}`);
  if (result.timedOut) throw new HostTransferError(`The host took too long to ${what}.`);
  const lines = result.stdout.split('\n')
    .map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
    .filter((line) => line.startsWith(LINE_PREFIX))
    .map((line) => line.slice(LINE_PREFIX.length));
  return { lines, code: result.code, stderr: result.stderr };
}

async function runFolderScript(access: HostCommandAccess, args: string[], what: string): Promise<string[]> {
  const { lines, code, stderr } = await runHostScript(access, FOLDER_SCRIPT, 'kangentic-artifacts', args, what);
  const failure = lines.find((line) => line.startsWith('error:'));
  if (failure) throw new HostTransferError(`The host could not ${what}: ${failure.slice('error:'.length)}.`);
  if (lines.includes('refused')) throw new HostTransferError(`The host refused to ${what}: the path is outside the project's artifacts folder or the host's home folder.`);
  if (code !== 0) throw new HostTransferError(stderr.trim() || `The host could not ${what}: its shell exited with ${String(code)}.`);
  // A script cut short (a killed shell, a closed channel) printed no ending: it is not "done".
  if (!lines.includes('ok') && !lines.includes('missing')) throw new HostTransferError(`The host did not finish when asked to ${what}.`);
  return lines;
}

/** `hostProjectFolder` is the project's folder as the host names it (`remote.path`), `folder` the `.kangentic` folder the files are in. */
export function hostArtifactFs(access: HostCommandAccess, hostProjectFolder: string, folder: string = ARTIFACTS_FOLDER): ArtifactFs {
  const posix = path.posix;
  const root = posix.join(hostProjectFolder, '.kangentic', folder);
  const guard = (target: string): void => {
    if (!isInsideRoot(root, target, posix)) throw new HostTransferError(`Refused a path outside the ${folder} folder.`);
  };
  return {
    location: 'host',
    root,
    join: (...parts) => posix.join(...parts),
    async readFile(filePath, maxBytes) {
      guard(filePath);
      const read = await readHostBytes(access, filePath, maxBytes, root);
      if (read.kind === 'missing') return null;
      if (read.kind === 'too-large') throw new HostTransferError(`${posix.basename(filePath)} is ${read.size} bytes, over the ${maxBytes}-byte limit.`);
      return read.bytes;
    },
    async openRead(filePath) {
      guard(filePath);
      // One ask for the size. Every read after it is checked against that size.
      const probe = await readHostRange(access, filePath, 0, 0, root);
      if (probe.kind === 'missing') return null;
      const size = probe.size;
      return {
        size,
        modifiedMs: null,
        async read(start, length) {
          const span = await readHostRange(access, filePath, start, length, root);
          if (span.kind === 'missing' || span.size !== size) throw new HostTransferError(`${posix.basename(filePath)} changed while it was being read.`);
          return span.bytes;
        },
        close: async () => undefined,
      };
    },
    async writeFile(filePath, bytes) {
      guard(filePath);
      await writeHostBytes(access, filePath, bytes, undefined, root);
    },
    async copyIn(filePath, source) {
      guard(filePath);
      // A file already on the host is copied there, so no byte of it crosses the link.
      if (source.place === 'host') return copyHostFile(access, source.path, filePath, source.size, root);
      return writeHostFileFrom(access, filePath, source.path, source.stop, root, source.onProgress);
    },
    async listDir(folderPath) {
      guard(folderPath);
      const lines = await runFolderScript(access, ['list', root, folderPath], 'list an artifact folder');
      if (lines.includes('missing')) return null;
      const entries: ArtifactDirEntry[] = [];
      for (const line of lines) {
        if (line.startsWith('dir:')) entries.push({ name: line.slice(4), isDirectory: true });
        else if (line.startsWith('file:')) entries.push({ name: line.slice(5), isDirectory: false });
      }
      return entries;
    },
    async treeBytes(folderPath) {
      guard(folderPath);
      const lines = await runFolderScript(access, ['size', root, folderPath], 'measure an artifact folder');
      const value = lines.find((line) => line.startsWith('bytes:'))?.slice('bytes:'.length) ?? '0';
      return /^\d+$/.test(value) ? Number(value) : 0;
    },
    async hashTree(folderPath) {
      guard(folderPath);
      const lines = await runFolderScript(access, ['hash', root, folderPath], 'hash an artifact folder');
      if (lines.includes('missing')) return null;
      const files: ArtifactFileHash[] = [];
      for (const line of lines) {
        const match = /^hash:(\d+):([0-9a-f]{64})?:(.+)$/.exec(line);
        if (match) files.push({ path: match[3], size: Number(match[1]), hash: match[2] ?? null });
      }
      return files;
    },
    async renameFolder(fromPath, toPath) {
      guard(fromPath);
      guard(toPath);
      await runFolderScript(access, ['rename', root, fromPath, toPath], 'save an artifact version');
    },
    async removeTree(folderPath) {
      guard(folderPath);
      await runFolderScript(access, ['remove', root, folderPath], 'delete artifact files');
    },
  };
}
