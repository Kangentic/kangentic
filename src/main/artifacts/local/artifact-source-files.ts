/**
 * What an agent hands `kangentic_artifact_save` (#1370): one file of any type,
 * or a folder holding a `canvas.json` or an `index.html`, named by a path where the
 * agent runs. For a remote project that is the host, so the files are listed
 * and read there ([[mcp-tool-host-values]]: an input path is a host path).
 *
 * A link inside the folder is skipped, never followed, on both machines.
 */

import fs from 'node:fs/promises';
import type { Stats } from 'node:fs';
import path from 'node:path';
import { isSafeRelativeFile } from '../../../shared/canvas-manifest';
import { convertFileReporting } from './convert-file-reporting';
import { MAX_ARTIFACT_FILES, MAX_ARTIFACT_FILE_BYTES, MAX_ARTIFACT_VERSION_BYTES } from '../../../shared/local-artifacts';
import { HostTransferError, readHostBytes, type HostCommandAccess } from '../../remote/host-transfer';
import { mapInBatches } from './artifact-fs';
import { runHostScript } from './host-artifact-fs';
import { LocalArtifactRefusal, type ArtifactFileInput } from './local-artifact-store';

/** Folders a save never takes in: version control and dependency trees an agent may leave beside its files. */
const SKIPPED_FOLDERS = new Set(['.git', 'node_modules', '.kangentic']);
/** Host reads in flight at once: each is a round trip, and 400 at once would crowd the link. */
const HOST_READ_CONCURRENCY = 6;

function tooMany(): LocalArtifactRefusal {
  return new LocalArtifactRefusal(`The folder holds more than ${MAX_ARTIFACT_FILES} files. Save only the artifact's own files.`);
}

function tooLarge(): LocalArtifactRefusal {
  return new LocalArtifactRefusal(`The folder holds more than ${MAX_ARTIFACT_VERSION_BYTES} bytes. Save only the artifact's own files.`);
}

function fileTooLarge(file: string): LocalArtifactRefusal {
  return new LocalArtifactRefusal(`${file} is larger than ${MAX_ARTIFACT_FILE_BYTES} bytes, the most one file of an artifact holds.`);
}

/**
 * A single file is a page. An HTML file is saved as `index.html`; any other type
 * is kept as it is beside a page that shows it (#1370 [42]), the way a dropped file is.
 */
function asPage(filePath: string, bytes: Buffer): ArtifactFileInput[] {
  return convertFileReporting(filePath.replace(/\\/g, '/').split('/').pop() ?? filePath, bytes).files;
}

/** The files at `sourcePath` on this computer. */
export async function readLocalSource(sourcePath: string): Promise<ArtifactFileInput[]> {
  if (!path.isAbsolute(sourcePath)) throw new LocalArtifactRefusal(`${sourcePath} is not an absolute path.`);
  let stat: Stats;
  try {
    stat = await fs.lstat(sourcePath);
  } catch { // report-ok: a path the agent mistyped is its own refusal, returned to it
    throw new LocalArtifactRefusal(`Nothing is at ${sourcePath}.`);
  }
  if (stat.isSymbolicLink()) throw new LocalArtifactRefusal(`${sourcePath} is a link. Pass the file or folder itself.`);
  if (stat.isFile()) {
    if (stat.size > MAX_ARTIFACT_FILE_BYTES) throw fileTooLarge(sourcePath);
    return asPage(sourcePath, await fs.readFile(sourcePath));
  }
  if (!stat.isDirectory()) throw new LocalArtifactRefusal(`${sourcePath} is neither a file nor a folder.`);

  const files: ArtifactFileInput[] = [];
  let total = 0;
  const walk = async (folder: string, prefix: string): Promise<void> => {
    const entries = await fs.readdir(folder, { withFileTypes: true });
    for (const entry of entries) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const entryPath = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_FOLDERS.has(entry.name)) await walk(entryPath, relative);
        continue;
      }
      if (!entry.isFile()) continue;
      if (files.length >= MAX_ARTIFACT_FILES) throw tooMany();
      // Sized before it is read, so a stray video beside the page is refused, not loaded.
      const size = (await fs.lstat(entryPath)).size;
      if (size > MAX_ARTIFACT_FILE_BYTES) throw fileTooLarge(relative);
      if (total + size > MAX_ARTIFACT_VERSION_BYTES) throw tooLarge();
      const bytes = await fs.readFile(entryPath);
      total += bytes.length;
      if (total > MAX_ARTIFACT_VERSION_BYTES) throw tooLarge();
      files.push({ path: relative, bytes });
    }
  };
  await walk(sourcePath, '');
  return files;
}

/**
 * Arguments: `path max`. Lists a folder's plain files beneath the home, links
 * skipped, as `KG:file:<relative path>`; or says it is one file beneath the
 * home (`KG:single`), missing (`KG:missing`), outside the home or a link
 * (`KG:refused`), or past `max` files (`KG:toomany`). A folder it cannot enter
 * or a `find` that fails part way is `KG:error:...`, never a short list. Every
 * line `find` prints starts with `./`, so its own error line never reads as a
 * file. Exported for its real-shell test.
 */
export const LIST_SOURCE_SCRIPT = `
home=$(cd "$HOME" 2>/dev/null && pwd -P) || { echo KG:error:no-home; exit 3; }
src=$1; max=$2
case "$src" in /*) ;; *) echo KG:refused; exit 0 ;; esac
case "$max" in ''|*[!0-9]*) echo KG:error:bad-number; exit 3 ;; esac
[ -L "$src" ] && { echo KG:refused; exit 0; }
if [ -f "$src" ]; then
  parent=$(cd "$(dirname "$src")" 2>/dev/null && pwd -P) || { echo KG:missing; exit 0; }
  case "$parent/" in "$home"/*) echo KG:single ;; *) echo KG:refused ;; esac
  exit 0
fi
[ -d "$src/" ] || { echo KG:missing; exit 0; }
real=$(cd "$src/" 2>/dev/null && pwd -P) || { echo KG:error:cd; exit 3; }
case "$real/" in "$home"/*) ;; *) echo KG:refused; exit 0 ;; esac
cd "$real" 2>/dev/null || { echo KG:error:cd; exit 3; }
count=0
{ find . \\( -name .git -o -name node_modules -o -name .kangentic \\) -prune -o -type f -print || echo KG:error:find; } | while IFS= read -r file; do
  case "$file" in KG:error:*) echo "$file"; continue ;; esac
  count=$((count + 1))
  if [ "$count" -gt "$max" ]; then echo KG:toomany; break; fi
  echo "KG:file:\${file#./}"
done
echo KG:ok
`.trim();

/** The files at `sourcePath` on a remote project's host. */
export async function readHostSource(access: HostCommandAccess, sourcePath: string): Promise<ArtifactFileInput[]> {
  const what = `read ${sourcePath}`;
  const { lines, code } = await runHostScript(access, LIST_SOURCE_SCRIPT, 'kangentic-artifact-source', [sourcePath, String(MAX_ARTIFACT_FILES)], what);
  const answered = lines.includes('ok') || lines.includes('single') || lines.includes('missing') || lines.includes('refused');
  if (lines.some((line) => line.startsWith('error:')) || code !== 0 || !answered) {
    throw new HostTransferError(`The host could not list ${sourcePath}.`);
  }
  if (lines.includes('refused')) throw new LocalArtifactRefusal(`${sourcePath} is not a plain file or folder beneath this host's home folder.`);
  if (lines.includes('missing')) throw new LocalArtifactRefusal(`Nothing is at ${sourcePath} on the host.`);
  if (lines.includes('toomany')) throw tooMany();

  const readOne = async (hostPath: string, shownAs: string): Promise<Buffer> => {
    const read = await readHostBytes(access, hostPath, MAX_ARTIFACT_FILE_BYTES);
    if (read.kind === 'missing') throw new LocalArtifactRefusal(`${hostPath} went away while it was being saved.`);
    if (read.kind === 'too-large') throw fileTooLarge(shownAs);
    return read.bytes;
  };

  if (lines.includes('single')) return asPage(sourcePath, await readOne(sourcePath, sourcePath));

  const relatives = lines.filter((line) => line.startsWith('file:')).map((line) => line.slice('file:'.length));
  // Checked before any read: a name the save would refuse anyway (a newline split it,
  // a `..` segment) must not name a path outside the folder to read.
  const unsafe = relatives.find((relative) => !isSafeRelativeFile(relative));
  if (unsafe !== undefined) throw new LocalArtifactRefusal(`"${unsafe}" in ${sourcePath} is not a name an artifact can hold. Rename it or leave it out.`);
  let total = 0;
  return mapInBatches(relatives, HOST_READ_CONCURRENCY, async (relative) => {
    const bytes = await readOne(path.posix.join(sourcePath, relative), relative);
    total += bytes.length;
    if (total > MAX_ARTIFACT_VERSION_BYTES) throw tooLarge();
    return { path: relative, bytes };
  });
}
