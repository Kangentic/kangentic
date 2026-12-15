import fs from 'node:fs';
import path from 'node:path';

/**
 * What a stat of a path proves: `present`, `missing` (ENOENT and nothing else),
 * or `unknown` for any other failure, such as a permission error, a locked file
 * or a distro path this machine cannot read.
 */
export type FileState = 'present' | 'missing' | 'unknown';

export async function fileStateOf(filePath: string): Promise<FileState> {
  try {
    await fs.promises.stat(filePath);
    return 'present';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unknown';
  }
}

/**
 * True only when the path does not exist (ENOENT). A permission error, a
 * locked file or any other failure is not proof of absence, so it answers
 * false. The resume check's verdicts rest on this one rule
 * (`resume-conversation-guard.ts`, each adapter's `proveConversationGone`).
 */
export async function isConfirmedMissing(filePath: string): Promise<boolean> {
  return (await fileStateOf(filePath)) === 'missing';
}

/**
 * False for a Linux path on Windows, as a WSL session with no recorded distro
 * reports it. Windows reads `/home/...` as a folder of the current drive, where
 * a missing file says nothing about the one in the distro.
 */
export function namesAFileHere(absolutePath: string): boolean {
  return process.platform !== 'win32' || path.parse(absolutePath).root.length > 1;
}
