/**
 * `removal-block.ts`: the word a report uses for what kept an entry on disk, and
 * the entry a toast names. A wrong word sends a triage after the wrong cause, and
 * a wrong path opens the wrong folder.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';

const readlink = vi.hoisted(() => vi.fn<(target: string) => Promise<string>>());

vi.mock('../../src/main/git/original-fs', () => ({ default: { promises: { readlink } } }));

import { blockedPathInside, markRulesCleared, removalBlockOf } from '../../src/main/git/removal-block';

const FOLDER = path.resolve(path.join('/', 'mock', 'project', '.kangentic'));
const ENTRY = path.join(FOLDER, 'worktrees', '42', 'cache');

function filesystemError(code: string, syscall?: string, target?: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: simulated`), { code, syscall, path: target });
}

afterEach(() => { readlink.mockReset(); });

describe('removalBlockOf', () => {
  it.each(['readlink', 'scandir', 'opendir', 'lstat', 'stat'])('a refused %s is no_access, without asking again', async (syscall) => {
    // A folder that cannot be listed on macOS or Linux still answers readlink.
    expect(await removalBlockOf(filesystemError('EACCES', syscall, ENTRY))).toBe('no_access');
    expect(readlink).not.toHaveBeenCalled();
  });

  it('a refused delete is no_access when the entry cannot be read either', async () => {
    readlink.mockRejectedValue(filesystemError('EPERM', 'readlink', ENTRY));
    expect(await removalBlockOf(filesystemError('EPERM', 'unlink', ENTRY))).toBe('no_access');
    expect(readlink).toHaveBeenCalledWith(ENTRY);
  });

  it('a refused delete is no_delete when the entry can be read', async () => {
    readlink.mockRejectedValue(filesystemError('EINVAL', 'readlink', ENTRY));
    expect(await removalBlockOf(filesystemError('EPERM', 'rmdir', ENTRY))).toBe('no_delete');
  });

  it('a refused delete is no_delete_cleared once the access rules were cleared, and no other word changes', async () => {
    readlink.mockRejectedValue(filesystemError('EINVAL', 'readlink', ENTRY));
    const refused = filesystemError('EACCES', 'rmdir', ENTRY);
    const unreadable = filesystemError('EACCES', 'scandir', ENTRY);
    const busy = filesystemError('EBUSY', 'rmdir', ENTRY);
    for (const error of [refused, unreadable, busy]) markRulesCleared(error);
    expect(await removalBlockOf(refused)).toBe('no_delete_cleared');
    expect(await removalBlockOf(unreadable)).toBe('no_access');
    expect(await removalBlockOf(busy)).toBe('held');
  });

  it('a busy entry is held, also inside the error a timed-out removal wraps it in', async () => {
    const busy = filesystemError('EBUSY', 'rmdir', ENTRY);
    expect(await removalBlockOf(busy)).toBe('held');
    expect(await removalBlockOf(new Error('Could not remove in time', { cause: busy }))).toBe('held');
  });

  it('an entry that went before it was looked at, any other errno and a value that is no error are other', async () => {
    readlink.mockRejectedValue(filesystemError('ENOENT', 'readlink', ENTRY));
    expect(await removalBlockOf(filesystemError('EPERM', 'unlink', ENTRY))).toBe('other');
    expect(await removalBlockOf(filesystemError('EIO', 'unlink', ENTRY))).toBe('other');
    expect(await removalBlockOf(undefined)).toBe('other');
  });
});

describe('blockedPathInside', () => {
  it('answers the entry below the folder, also through a wrapping error', () => {
    const denied = filesystemError('EPERM', 'readlink', ENTRY);
    expect(blockedPathInside(FOLDER, denied)).toBe(ENTRY);
    expect(blockedPathInside(FOLDER, new Error('Could not remove in time', { cause: denied }))).toBe(ENTRY);
    const dotted = path.join(FOLDER, '..cache');
    expect(blockedPathInside(FOLDER, filesystemError('EPERM', 'readlink', dotted))).toBe(dotted);
  });

  it('answers nothing for the folder itself, a path outside it or an error that names none', () => {
    expect(blockedPathInside(FOLDER, filesystemError('EBUSY', 'rmdir', FOLDER))).toBeUndefined();
    expect(blockedPathInside(FOLDER, filesystemError('EPERM', 'unlink', path.dirname(FOLDER)))).toBeUndefined();
    expect(blockedPathInside(FOLDER, filesystemError('EPERM', 'unlink', `${FOLDER}-other`))).toBeUndefined();
    expect(blockedPathInside(FOLDER, filesystemError('EPERM'))).toBeUndefined();
  });
});
