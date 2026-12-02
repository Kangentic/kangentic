/**
 * Staged left the Changes panel's scope control and became a group inside
 * Working. A task or a default saved before that still holds 'staged', and it
 * has to open Working rather than a scope with no control lit.
 */
import { describe, expect, it } from 'vitest';
import { scopeForGroup, stagingPaths, toLiveScope } from '../../src/renderer/components/dialogs/task-detail/changes/changes-scope';

describe('toLiveScope', () => {
  it('opens a saved Staged scope as Working', () => {
    expect(toLiveScope('staged')).toBe('working');
  });

  it('keeps Working and Branch, and reads nothing saved as Working', () => {
    expect(toLiveScope('working')).toBe('working');
    expect(toLiveScope('branch')).toBe('branch');
    expect(toLiveScope(undefined)).toBe('working');
  });
});

describe('scopeForGroup', () => {
  it('reads the Staged Changes group from the index and Changes from the worktree', () => {
    expect(scopeForGroup('working', 'staged')).toBe('staged');
    expect(scopeForGroup('working', 'changes')).toBe('working');
  });

  it('ignores the group on Branch, which has none', () => {
    expect(scopeForGroup('branch', 'staged')).toBe('branch');
  });
});

/**
 * A staged rename is one row named by its new path, but git holds it as two
 * index entries. Unstaging only the new path left the old path's deletion
 * staged (measured in /preview: `D  staged-old.ts` stayed in Staged Changes).
 */
describe('stagingPaths', () => {
  const rename = { path: 'src/new-name.ts', oldPath: 'src/old-name.ts' };
  const edit = { path: 'src/edit.ts' };

  it('names a renamed file by both its paths', () => {
    expect(stagingPaths(['src/new-name.ts'], [rename, edit])).toEqual(['src/new-name.ts', 'src/old-name.ts']);
  });

  it('leaves a file that was not renamed, and a path the list does not hold, as named', () => {
    expect(stagingPaths(['src/edit.ts', 'src/gone.ts'], [rename, edit])).toEqual(['src/edit.ts', 'src/gone.ts']);
  });

  it('names each path once', () => {
    expect(stagingPaths(['src/new-name.ts', 'src/old-name.ts'], [rename])).toEqual(['src/new-name.ts', 'src/old-name.ts']);
  });
});
