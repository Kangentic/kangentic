/**
 * The git directory a `.git` file names, as git wrote it on the `gitdir:` line (often relative to the
 * file's folder), or null when the text has no such line. Each caller reads the file and answers for a
 * read that failed in its own way, so this takes the text and imports nothing.
 */
export function gitDirPointerIn(gitFileText: string): string | null {
  return /^gitdir:\s*(.+?)\s*$/m.exec(gitFileText)?.[1] ?? null;
}
