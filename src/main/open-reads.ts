import fs from 'node:fs';
import path from 'node:path';

/**
 * The files this process is reading asynchronously right now.
 *
 * Windows refuses a rename onto a file that is open, and the holder can be this process.
 * `safeWriteJson` waits out a held target by blocking main's thread, so an async read of that
 * same target can never finish and close its handle, and every retry fails (Sentry
 * DESKTOP-7N). A file that main reads with `fs.promises` and writes through `safeWriteJson` is
 * therefore read through `readFileTracked`, and its writer asks `openReadBlockingRename`
 * before it writes.
 */
const openReads = new Map<string, Set<Promise<string>>>();

/**
 * How long a write waits for the reads of its target to close. A read on a drive that stopped
 * answering may never end. The write is then tried anyway, and fails and reports like any other.
 */
const OPEN_READ_WAIT_MS = 5_000;

/** One entry per file: `C:\p\x` and `c:/p/X` are the same file on Windows. */
function fileKey(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * `fs.promises.readFile` as UTF-8, recorded for as long as it holds the file open. The record is
 * gone before the caller's continuation runs, so a caller may write the file it just read.
 */
export async function readFileTracked(filePath: string): Promise<string> {
  const key = fileKey(filePath);
  const read = fs.promises.readFile(filePath, 'utf-8');
  const reads = openReads.get(key) ?? new Set<Promise<string>>();
  reads.add(read);
  openReads.set(key, reads);
  try {
    return await read;
  } finally {
    reads.delete(read);
    if (reads.size === 0) openReads.delete(key);
  }
}

/** Whether a rename onto `filePath` would meet a read of this process's own. Never off Windows. */
export function isRenameBlockedByOpenRead(filePath: string): boolean {
  return process.platform === 'win32' && openReads.has(fileKey(filePath));
}

/**
 * Null when a write to `filePath` can go ahead now. Otherwise a promise that resolves once this
 * process's reads of it have closed, or after `OPEN_READ_WAIT_MS`. It never rejects.
 */
export function openReadBlockingRename(filePath: string): Promise<void> | null {
  return isRenameBlockedByOpenRead(filePath) ? waitForOpenReads(fileKey(filePath)) : null;
}

async function waitForOpenReads(key: string): Promise<void> {
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve();
    }, OPEN_READ_WAIT_MS);
    timer.unref();
  });
  // Asked again after each wait, since another reader may have opened the file meanwhile.
  for (let reads = openReads.get(key); reads && !timedOut; reads = openReads.get(key)) {
    await Promise.race([Promise.allSettled([...reads]), timeout]);
  }
  clearTimeout(timer);
}
