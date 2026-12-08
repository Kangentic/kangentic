import fs from 'node:fs';
import path from 'node:path';
import { isGitRepo } from '../../git/git-checks';
import { removeLocalGitExcludeBlock, seedLocalGitExcludesOnce } from '../../agent/shared/git-exclude';

/**
 * The text of `<project>/.kangentic/.gitignore`. A `*` in a folder's own
 * ignore file hides the folder from git, that file included, so
 * `.kangentic/` (which holds `mcp-config.json` and its MCP token) stays out of
 * `git status` and `git add -A` whatever the repository's ignore files say.
 */
export const KANGENTIC_FOLDER_GITIGNORE = '# Written by Kangentic: this folder is local to this machine.\n*\n';

/**
 * The line that marks Kangentic's block in `.git/info/exclude`. While it is
 * there the block is never written again, so a line the user deletes from the
 * block stays deleted.
 */
export const PROJECT_EXCLUDE_MARKER = '# kangentic: local project files (added once; delete a line to track that file)';

/**
 * The paths that are this machine's own in every project, kept out of git locally.
 * The OpenCode activity plugin is not one of them: OpenCode 2's copy
 * (`.opencode/plugins/kangentic-activity/`) is excluded by the adapter at spawn
 * time (shared/git-exclude.ts), so a project that never uses OpenCode gets no
 * stray entry.
 */
export const PROJECT_EXCLUDE_PATTERNS = [
  '.kangentic/',
  '.claude/settings.local.json',
  'kangentic.local.json',
];

/**
 * Keep Kangentic's local files out of git without editing a tracked file.
 *
 * 1. `.kangentic/.gitignore` ignores the folder it sits in. It is Kangentic's
 *    own file, so it is rewritten whenever it is missing or changed, and it
 *    works before the folder is a git repository.
 * 2. `.git/info/exclude`, git's untracked per-clone ignore file, gets the
 *    three patterns once. A worktree reads the repository's common copy, so
 *    one write covers every task worktree. An ignore rule never hides a
 *    tracked file, so a `.claude/settings.local.json` a team commits keeps
 *    showing its changes.
 *
 * The repository's `.gitignore` is never read or written: it is shared with
 * every collaborator, and lines Kangentic added there would come back after
 * every revert.
 *
 * Async and safe to fire-and-forget: nothing downstream of a project open
 * reads its effect. Never rejects.
 */
export async function ensureLocalIgnores(projectPath: string): Promise<void> {
  const folderIgnorePath = path.join(projectPath, '.kangentic', '.gitignore');
  // 1. The folder's own ignore file.
  try {
    let current: string | null = null;
    try {
      current = await fs.promises.readFile(folderIgnorePath, 'utf-8');
    } catch {
      // report-ok: ENOENT before the first open, and the write below creates the file.
    }
    if (current !== KANGENTIC_FOLDER_GITIGNORE) {
      // Not recursive: a project folder that is gone (moved or renamed on disk)
      // must not be recreated empty at the stale path.
      try {
        await fs.promises.mkdir(path.dirname(folderIgnorePath));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      await fs.promises.writeFile(folderIgnorePath, KANGENTIC_FOLDER_GITIGNORE);
    }
  } catch (error) {
    // report-ok: a read-only project folder or a network drive refuses the write, and
    // nothing downstream of a project open reads this file's result.
    console.warn(`[PROJECT_OPEN] Could not write .kangentic/.gitignore at ${projectPath}:`, error);
  }

  // 2. The clone's exclude file, once.
  try {
    if (!isGitRepo(projectPath)) return;
    seedLocalGitExcludesOnce(projectPath, PROJECT_EXCLUDE_MARKER, PROJECT_EXCLUDE_PATTERNS);
  } catch (error) {
    // report-ok: a read-only or unreadable .git refuses the seed, which leaves these files
    // visible in git status and changes nothing else. `.kangentic/` stays hidden by step 1.
    console.warn(`[PROJECT_OPEN] Could not update .git/info/exclude at ${projectPath}:`, error);
  }
}

/**
 * Take the block `ensureLocalIgnores` wrote out of the clone's
 * `.git/info/exclude`, for a project delete. A line the user or an agent spawn
 * wrote outside the block stays. Throws on a read or write failure.
 */
export function removeLocalIgnores(projectPath: string): void {
  removeLocalGitExcludeBlock(projectPath, PROJECT_EXCLUDE_MARKER, PROJECT_EXCLUDE_PATTERNS);
}
