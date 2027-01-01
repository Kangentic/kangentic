/**
 * The Done move's background deleter against real macOS access control lists
 * (Sentry DESKTOP-8B). A rule that denies deleting answers `EACCES` and survives
 * `chmod 0700`, so the deleter clears the rules on what is left of the copy.
 *
 * Only a Mac shows what this rests on: that the kernel answers that way, and
 * that the real `find` and `chmod` reach no file outside the copy. The decisions
 * around it run on every OS in `removed-worktrees-drain.test.ts`. The macOS run
 * is a step of `.github/workflows/macos-spawn-helper.yml`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The macOS job installs without the Electron binary, and importing the real package downloads it.
vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), isPackaged: false, getVersion: () => '0.0.0', on: () => undefined },
}));

import {
  removedWorktreesRootFor,
  scheduleRemovedWorktreeDeletion,
  _resetRemovedWorktreeDeletionForTests,
  _whenRemovedWorktreeDeletionIdleForTests,
} from '../../src/main/git/removed-worktrees';

describe.skipIf(process.platform !== 'darwin')('a set-aside copy with real access rules (macOS)', () => {
  let scratch = '';
  let projectPath = '';
  let copy = '';

  beforeEach(() => {
    // Root passes every rule, so a run as root would prove nothing.
    expect(process.getuid?.()).not.toBe(0);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-removed-acl-'));
    projectPath = path.join(scratch, 'project');
    copy = path.join(removedWorktreesRootFor(projectPath), `42-${Date.now().toString(36)}-0a1b2c`);
    fs.mkdirSync(copy, { recursive: true });
  });

  afterEach(() => {
    _resetRemovedWorktreeDeletionForTests();
    execFileSync('/bin/chmod', ['-R', '-N', scratch]);
    fs.rmSync(scratch, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function denyEveryone(right: 'delete' | 'delete_child', target: string): void {
    execFileSync('/bin/chmod', ['+a', `everyone deny ${right}`, target]);
  }

  function rulesOf(target: string): string {
    return execFileSync('/bin/ls', ['-lde', target], { encoding: 'utf8' });
  }

  function makeDirectory(...segments: string[]): string {
    const directory = path.join(...segments);
    fs.mkdirSync(directory, { recursive: true });
    return directory;
  }

  function makeFile(...segments: string[]): string {
    const file = path.join(...segments);
    fs.writeFileSync(file, '\n');
    return file;
  }

  async function drain(): Promise<void> {
    scheduleRemovedWorktreeDeletion(projectPath);
    await _whenRemovedWorktreeDeletionIdleForTests(projectPath);
  }

  it.each(['delete', 'delete_child'] as const)('a rule that denies %s refuses rmdir with EACCES, chmod 0700 or not', (right) => {
    const parent = makeDirectory(copy, 'parent');
    const folder = makeDirectory(parent, 'folder');
    denyEveryone(right, right === 'delete' ? folder : parent);

    expect(() => fs.rmdirSync(folder)).toThrow(expect.objectContaining({ code: 'EACCES', syscall: 'rmdir' }));
    fs.chmodSync(parent, 0o700);
    expect(() => fs.rmdirSync(folder)).toThrow(expect.objectContaining({ code: 'EACCES', syscall: 'rmdir' }));
  });

  it('removes a copy whose folders and files deny deleting, and leaves the rule on what a link points at', async () => {
    makeFile(copy, 'plain.txt');
    denyEveryone('delete', makeDirectory(copy, 'denied-folder', 'inner'));
    const denyingParent = makeDirectory(copy, 'denying-parent');
    makeDirectory(denyingParent, 'folder');
    makeFile(denyingParent, 'file.txt');
    const outside = makeDirectory(scratch, 'outside');
    makeFile(outside, 'keep.txt');
    denyEveryone('delete', outside);
    fs.symlinkSync(outside, path.join(denyingParent, 'link'));
    denyEveryone('delete_child', denyingParent);
    denyEveryone('delete', makeFile(copy, 'denied-file.txt'));

    await drain();

    expect(fs.existsSync(copy)).toBe(false);
    expect(rulesOf(outside)).toContain('deny delete');
    expect(fs.existsSync(path.join(outside, 'keep.txt'))).toBe(true);
  });

  it('leaves the rule on a file that is also linked from outside the copy', async () => {
    const outsideFile = makeFile(makeDirectory(scratch, 'store'), 'shared.js');
    const sharedFile = path.join(makeDirectory(copy, 'node_modules'), 'shared.js');
    fs.linkSync(outsideFile, sharedFile);
    denyEveryone('delete', outsideFile);
    denyEveryone('delete', makeDirectory(copy, 'denied-folder'));

    await drain();

    expect(rulesOf(outsideFile)).toContain('deny delete');
    // Everything that is only the copy's went.
    expect(fs.readdirSync(copy)).toEqual(['node_modules']);
    expect(fs.readdirSync(path.dirname(sharedFile))).toEqual(['shared.js']);
  });
});
