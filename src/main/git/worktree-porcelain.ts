/** One entry of `git worktree list --porcelain`. */
export interface PorcelainWorktree {
  /** As git prints it: a real path, with forward slashes. */
  path: string;
  head: string | null;
  /** The branch without `refs/heads/`, or null for a detached HEAD. */
  branch: string | null;
  /** Locked, which git also does to a worktree it is still making. Always false before git 2.31, which does not print it. */
  locked: boolean;
}

/**
 * Parse `git worktree list --porcelain`: paragraphs separated by blank lines, each
 * starting with `worktree <path>` and followed by `HEAD <sha>`, `branch <ref>` and
 * optional markers (`bare`, `detached`, `locked [reason]`, `prunable [reason]`).
 */
export function parseWorktreePorcelain(output: string): PorcelainWorktree[] {
  const parsed: PorcelainWorktree[] = [];
  const blocks = output.split(/\r?\n\r?\n/).map((block) => block.trim()).filter(Boolean);
  for (const block of blocks) {
    let worktreePath: string | null = null;
    let head: string | null = null;
    let branch: string | null = null;
    let locked = false;
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) {
        worktreePath = line.slice('worktree '.length);
      } else if (line.startsWith('HEAD ')) {
        head = line.slice('HEAD '.length);
      } else if (line.startsWith('branch ')) {
        // `refs/heads/<name>` -> `<name>`
        branch = line.slice('branch '.length).replace(/^refs\/heads\//, '');
      } else if (line === 'locked' || line.startsWith('locked ')) {
        locked = true;
      }
    }
    if (worktreePath) parsed.push({ path: worktreePath, head, branch, locked });
  }
  return parsed;
}
