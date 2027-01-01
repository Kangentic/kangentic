import { execFileAsync, execRunFailureOf } from '../utility-process/off-main-exec';

/** What is left of a copy is a few folders, and a project relocation waits for the deleter. */
const CLEAR_TIMEOUT_MS = 10_000;

/**
 * Clear the macOS access control lists on a folder Kangentic is deleting, and on
 * what is under it. A rule that denies `delete` or `delete_child` refuses a delete
 * with `EACCES`, and `chmod` with a mode leaves it in place (measured, see
 * worktree-lifecycle.md). Resolves false when the command failed. Never throws.
 *
 * Nothing outside the folder changes:
 * - `find` enters no link and, with `-x`, no other volume. `-h` makes `chmod` act
 *   on a link itself, should one take a folder's place in between. Without it
 *   `chmod -N` clears the rules of what the link points at.
 * - A rule belongs to the file, not to its name. A file with a second name may be
 *   in a package store or a live worktree (pnpm hard-links them), so only files
 *   with one name are touched.
 *
 * Only for a path that passed `assertRemovedWorktreeEntry`.
 */
export async function clearAccessRules(folderPath: string): Promise<boolean> {
  try {
    await execFileAsync('/usr/bin/find', [
      '-x', folderPath,
      '(', '-type', 'd', '-o', '-type', 'f', '-links', '1', ')',
      '-exec', '/bin/chmod', '-h', '-N', '{}', '+',
    ], { timeout: CLEAR_TIMEOUT_MS });
    return true;
  } catch (error) {
    // report-ok: the caller deletes again, and treats a refusal then like any other. A project
    // delete reports it. The drain reports a copy set aside in this run that is still refused on
    // the second look, and retries an older one with a log line.
    const { kind, exitCode } = execRunFailureOf(error);
    console.warn(`[REMOVED-WORKTREES] Could not clear access rules (${kind}${exitCode === null ? '' : ` ${exitCode}`})`);
    return false;
  }
}
