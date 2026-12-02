import type { ChangesFileGroup, GitDiffScope } from '../../../../../shared/types';

/** The scopes the Changes panel offers: Working (with its two groups) and Branch. */
export type LiveChangesScope = 'working' | 'branch';

/**
 * The scope the panel shows for a saved one. Staged was its own scope before it
 * became a group inside Working, so a task or a default saved as Staged opens
 * Working. Main still serves the `staged` scope, which the Staged Changes group
 * reads.
 */
export function toLiveScope(saved: GitDiffScope | undefined): LiveChangesScope {
  return saved === 'branch' ? 'branch' : 'working';
}

/** The scope one file's diff is read in: the Staged Changes group reads the index. */
export function scopeForGroup(scope: LiveChangesScope, group: ChangesFileGroup): GitDiffScope {
  return scope === 'working' && group === 'staged' ? 'staged' : scope;
}

/**
 * The paths a stage or unstage names for the rows it acts on. A staged rename is
 * one row under its new path, but two index entries, so its old path goes too:
 * unstaging the new path alone leaves the old one's deletion staged.
 */
export function stagingPaths(paths: readonly string[], groupFiles: ReadonlyArray<{ path: string; oldPath?: string }>): string[] {
  const named = new Set<string>();
  for (const filePath of paths) {
    named.add(filePath);
    const oldPath = groupFiles.find((file) => file.path === filePath)?.oldPath;
    if (oldPath) named.add(oldPath);
  }
  return [...named];
}
