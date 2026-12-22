import { promises as fsPromises } from 'node:fs';
import * as path from 'node:path';
import { gitDirPointerIn } from '../../../shared/git-file-pointer';
import { isLexicallyInside } from '../../../shared/path-containment';
import { physicalPath } from './physical-path';

/**
 * The repository root Claude Code keys a folder's trust by, or null when there is none to trust.
 *
 * Since 2.1.337 Claude decides folder trust by repository: a folder's own `hasTrustDialogAccepted`
 * entry no longer skips the dialog, which now reads "This folder is part of the repository at ...",
 * and only the repository root's entry counts. Read off the 2.1.337 binary, the root is the folder
 * that holds `.git`, and for a linked worktree the main checkout: its `.git` file names
 * `<common>/worktrees/<name>`, whose `commondir` names `<root>/.git`. This mirrors that lookup with
 * file reads only, since main starts no process (`main-starts-no-process.md`), so no `git rev-parse`.
 *
 * Null for:
 * - a folder in no repository, or behind a symlinked `.git`, which Claude also refuses;
 * - a bare repository's worktree (a common dir with no `.git` segment, the `.bare` layout), which
 *   Claude keys as `worktrees:<root>`, a key Kangentic does not write;
 * - a `.git` file whose git directory does not exist on this computer, such as one WSL git wrote
 *   as `/mnt/c/...` for a folder on a Windows drive;
 * - a root that is one of `homesNeverTrusted` or holds one (a dotfiles repository). Trusting it
 *   would trust every folder under the home, which is more than the user granted by adding a
 *   project. Both sides compare with their links resolved, so a home reached through a link
 *   (`/home` linked to `/var/home`) is still found under a root git wrote as a real path;
 * - a folder that cannot be read. The cost is one trust dialog, and the spawn still runs.
 *
 * A submodule's `.git` file has no `commondir`, so its root is the submodule's own folder.
 */
export async function claudeRepositoryRoot(directory: string, homesNeverTrusted: readonly string[]): Promise<string | null> {
  const root = await repositoryRootOf(path.resolve(directory));
  if (root === null) return null;
  const physicalRoot = await physicalPath(root);
  const physicalHomes = await Promise.all(homesNeverTrusted.map((home) => physicalPath(path.resolve(home))));
  return physicalHomes.some((home) => isLexicallyInside(home, physicalRoot)) ? null : root;
}

async function repositoryRootOf(start: string): Promise<string | null> {
  let directory = start;
  for (;;) {
    const dotGit = path.join(directory, '.git');
    let stats;
    try {
      stats = await fsPromises.lstat(dotGit);
    } catch (error) {
      // report-ok: no `.git` here sends the walk up a level; any other failure leaves the folder
      // untrusted, and Claude asks its own dialog.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
      stats = null;
    }
    if (stats?.isSymbolicLink()) return null;
    if (stats?.isDirectory()) return directory;
    if (stats?.isFile()) return rootFromGitFile(directory, dotGit);
    const parent = path.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}

/** The root a `.git` file belongs to: the main checkout for a linked worktree, else its own folder. */
async function rootFromGitFile(directory: string, dotGit: string): Promise<string | null> {
  try {
    const pointer = gitDirPointerIn(await fsPromises.readFile(dotGit, 'utf8'));
    if (pointer === null) return null;
    const gitDirectory = path.resolve(directory, pointer);
    const commonDirectoryLine = await fsPromises.readFile(path.join(gitDirectory, 'commondir'), 'utf8').catch((error: NodeJS.ErrnoException) => {
      // report-ok: no `commondir` is a submodule or a separate git dir, rooted at its own folder.
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (commonDirectoryLine === null) {
      // A git directory that is not there at all names no repository this computer can read.
      return (await fsPromises.stat(gitDirectory)).isDirectory() ? directory : null;
    }
    const commonDirectory = path.resolve(gitDirectory, commonDirectoryLine.trim());
    return path.basename(commonDirectory) === '.git' ? path.dirname(commonDirectory) : null;
  } catch {
    // report-ok: an unreadable `.git` file or git directory, or one that is gone, leaves the folder
    // untrusted, and Claude asks its own dialog. The spawn still runs.
    return null;
  }
}
