/**
 * `removeFolderWithinBudget` (src/main/git/remove-folder-within-budget.ts) on a
 * real tree under `os.tmpdir()`: the delete of a removed project's
 * `.kangentic/` that keeps trying while another program holds a file.
 *
 * What a user loses if these go: a project delete that leaves a read-only file
 * behind, follows a junction into live code (a pnpm link out of the project),
 * keeps deleting after the folder was added again, or changes the mode of the
 * user's own project folder.
 *
 * Only `original-fs` is wrapped, to run a test's hook on each unlink. Every
 * call still reaches the real filesystem. No timer decides an outcome: the
 * abort test rides the hook, and the read-only parent test calls the walker
 * directly so the real 30 s budget never runs.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type nodeFs from 'node:fs';

const { control } = vi.hoisted(() => ({
  control: { onUnlink: null as null | ((targetPath: string) => void) },
}));

vi.mock('../../src/main/git/original-fs', async () => {
  const actual = await vi.importActual<typeof nodeFs>('node:fs');
  const promises = {
    ...actual.promises,
    unlink: async (targetPath: string): Promise<void> => {
      control.onUnlink?.(targetPath);
      await actual.promises.unlink(targetPath);
    },
  };
  return { default: { ...actual, promises } };
});

import { removeFolderWithinBudget } from '../../src/main/git/remove-folder-within-budget';
import { deleteTreeWithoutFollowingLinks } from '../../src/main/git/removed-worktrees';

vi.setConfig({ testTimeout: 30_000 });

let scratch = '';
const lockedDirectories: string[] = [];

function makeScratch(): string {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-remove-budget-'));
  return scratch;
}

afterEach(() => {
  control.onUnlink = null;
  for (const directory of lockedDirectories.splice(0)) {
    try { fs.chmodSync(directory, 0o700); } catch { /* already gone */ }
  }
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  scratch = '';
});

describe('removeFolderWithinBudget on a real tree', () => {
  it('removes a nested tree with a read-only file, and a directory link goes without its target', async () => {
    const base = makeScratch();
    const outside = path.join(base, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep\n');
    const folder = path.join(base, '.kangentic');
    const nested = path.join(folder, 'worktrees', 'task-one', 'deep');
    fs.mkdirSync(nested, { recursive: true });
    const readOnlyFile = path.join(nested, 'read-only.txt');
    fs.writeFileSync(readOnlyFile, 'locked\n');
    fs.chmodSync(readOnlyFile, 0o444);
    fs.writeFileSync(path.join(folder, 'config.json'), '{}\n');
    fs.symlinkSync(outside, path.join(folder, 'worktrees', 'task-one', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');

    await removeFolderWithinBudget(folder);

    expect(fs.existsSync(folder)).toBe(false);
    expect(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8')).toBe('keep\n');
  });

  it('stops before the next batch when the signal aborts mid-pass, and resolves with the rest still on disk', async () => {
    const folder = path.join(makeScratch(), '.kangentic');
    fs.mkdirSync(folder);
    // DELETE_BATCH_SIZE is 8: three batches, so an abort inside the first leaves the other two.
    const fileCount = 20;
    for (let fileIndex = 0; fileIndex < fileCount; fileIndex += 1) {
      fs.writeFileSync(path.join(folder, `file-${String(fileIndex).padStart(2, '0')}.txt`), '\n');
    }
    const controller = new AbortController();
    control.onUnlink = () => controller.abort();

    await expect(removeFolderWithinBudget(folder, controller.signal)).resolves.toBeUndefined();

    // The batch that was running finished, none after it started.
    expect(fs.readdirSync(folder)).toHaveLength(fileCount - 8);
  });
});

describe('the root of a delete is never made writable', () => {
  const cannotShowReadOnlyParent = process.platform === 'win32' || process.getuid?.() === 0;

  // Windows has no read-only bit on a directory, and root ignores it: both would pass
  // without the walker doing anything. removed-worktrees-drain.test.ts runs this
  // on any OS with the platform stubbed.
  it.skipIf(cannotShowReadOnlyParent)('fails when the parent is read-only and leaves the parent mode alone', async () => {
    const parent = path.join(makeScratch(), 'project');
    const folder = path.join(parent, '.kangentic');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'config.json'), '{}\n');
    fs.chmodSync(parent, 0o555);
    lockedDirectories.push(parent);

    await expect(deleteTreeWithoutFollowingLinks(folder, {
      beforeBatch: async () => true,
      onRemoved: () => undefined,
    })).rejects.toMatchObject({ code: expect.stringMatching(/^(EACCES|EPERM)$/) });

    expect(fs.statSync(parent).mode & 0o777).toBe(0o555);
    expect(fs.existsSync(folder)).toBe(true);
  });
});
