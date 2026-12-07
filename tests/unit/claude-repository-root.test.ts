/**
 * The repository root Claude Code keys a folder's trust by (since 2.1.337), found with file reads only.
 *
 * What a user loses if it breaks: a session that stops on "This folder is part of the repository at ...",
 * which no automated session answers, or a trust entry written for a root that holds the user's home,
 * which would trust every folder under it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeRepositoryRoot } from '../../src/main/agent/adapters/claude/repository-root';

let scratch: string;

function folder(...segments: string[]): string {
  const target = path.join(scratch, ...segments);
  fs.mkdirSync(target, { recursive: true });
  return target;
}

function file(target: string, content: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

/** Makes a symlink. False when this account may not create one (Windows without the privilege). */
function trySymlink(target: string, linkPath: string): boolean {
  try {
    fs.symlinkSync(target, linkPath, 'dir');
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM' && process.platform === 'win32') return false;
    throw error;
  }
}

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-repository-root-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe('claudeRepositoryRoot', () => {
  it('finds the folder that holds a .git directory, from a subfolder', async () => {
    const root = folder('repo');
    folder('repo', '.git');
    const inner = folder('repo', 'src', 'deep');
    expect(await claudeRepositoryRoot(inner, [])).toBe(path.resolve(root));
  });

  it('returns null for a folder in no repository', async () => {
    const inner = folder('plain', 'deep');
    expect(await claudeRepositoryRoot(inner, [])).toBeNull();
  });

  it('returns null behind a symlinked .git, without climbing to a repository above it', async (context) => {
    folder('repo', '.git');
    const elsewhere = folder('elsewhere', '.git');
    const inner = folder('repo', 'linked');
    if (!trySymlink(elsewhere, path.join(inner, '.git'))) context.skip();
    expect(await claudeRepositoryRoot(inner, [])).toBeNull();
  });

  it('returns null when .git cannot be inspected, without climbing to a repository above it', async () => {
    folder('repo', '.git');
    const inner = folder('repo', 'locked');
    const innerDotGit = path.join(inner, '.git');
    const realLstat = fs.promises.lstat.bind(fs.promises);
    vi.spyOn(fs.promises, 'lstat').mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
      if (String(target) === innerDotGit) {
        return Promise.reject(Object.assign(new Error('permission denied'), { code: 'EACCES' }));
      }
      return (realLstat as (...args: unknown[]) => Promise<fs.Stats>)(target, ...rest);
    }) as unknown as typeof fs.promises.lstat);
    expect(await claudeRepositoryRoot(inner, [])).toBeNull();
  });

  it('returns null for a .git file with no gitdir line', async () => {
    const inner = folder('odd');
    file(path.join(inner, '.git'), '');
    expect(await claudeRepositoryRoot(inner, [])).toBeNull();
    file(path.join(inner, '.git'), 'something else entirely\n');
    expect(await claudeRepositoryRoot(inner, [])).toBeNull();
  });

  it('roots a submodule, whose relative gitdir has no commondir, at its own folder', async () => {
    const superproject = folder('super');
    folder('super', '.git', 'modules', 'lib');
    const submodule = folder('super', 'vendor', 'lib');
    file(path.join(submodule, '.git'), 'gitdir: ../../.git/modules/lib\n');
    expect(await claudeRepositoryRoot(path.join(submodule, 'src'), [])).toBe(path.resolve(submodule));
    expect(await claudeRepositoryRoot(submodule, [])).not.toBe(path.resolve(superproject));
  });

  it('roots a linked worktree at its main checkout, with a relative gitdir and CRLF line endings', async () => {
    const main = folder('repo');
    folder('repo', '.git', 'worktrees', 'wt');
    file(path.join(main, '.git', 'worktrees', 'wt', 'commondir'), '../..\r\n');
    const worktree = folder('wt-folder');
    file(path.join(worktree, '.git'), 'gitdir: ../repo/.git/worktrees/wt\r\n');
    expect(await claudeRepositoryRoot(worktree, [])).toBe(path.resolve(main));
  });

  it('returns null for a bare repository layout, whose common directory is not a .git folder', async () => {
    folder('bare-root', '.bare', 'worktrees', 'wt');
    file(path.join(scratch, 'bare-root', '.bare', 'worktrees', 'wt', 'commondir'), '../..\n');
    const worktree = folder('bare-root', 'wt');
    file(path.join(worktree, '.git'), 'gitdir: ../.bare/worktrees/wt\n');
    expect(await claudeRepositoryRoot(worktree, [])).toBeNull();
  });

  it('returns null, not the worktree folder, when the git directory the .git file names does not exist', async () => {
    const worktree = folder('orphan');
    file(path.join(worktree, '.git'), 'gitdir: /mnt/c/nowhere/.git/worktrees/x\n');
    expect(await claudeRepositoryRoot(worktree, [])).toBeNull();
    file(path.join(worktree, '.git'), `gitdir: ${path.join(scratch, 'missing', '.git', 'worktrees', 'x')}\n`);
    expect(await claudeRepositoryRoot(worktree, [])).toBeNull();
  });

  describe('a home that must never be trusted', () => {
    it('returns null for a repository strictly above the home, and the root for an unrelated home', async () => {
      const root = folder('dotfiles');
      folder('dotfiles', '.git');
      const home = folder('dotfiles', 'user');
      const project = folder('dotfiles', 'user', 'project');
      const unrelated = folder('elsewhere-home');
      expect(await claudeRepositoryRoot(project, [home])).toBeNull();
      expect(await claudeRepositoryRoot(project, [unrelated])).toBe(path.resolve(root));
    });

    it('returns null when the root is the home itself', async () => {
      const home = folder('home');
      folder('home', '.git');
      expect(await claudeRepositoryRoot(home, [home])).toBeNull();
    });

    it('treats a home named with two leading dots as inside the root', async () => {
      const root = folder('repo');
      folder('repo', '.git');
      const home = folder('repo', '..home');
      expect(await claudeRepositoryRoot(root, [home])).toBeNull();
    });

    it.runIf(process.platform !== 'win32')('compares a home given through a symlink with its links resolved', async () => {
      const root = folder('repo');
      folder('repo', '.git');
      const realHome = folder('repo', 'user');
      const homeLink = path.join(scratch, 'home-link');
      fs.symlinkSync(realHome, homeLink, 'dir');
      expect(await claudeRepositoryRoot(root, [homeLink])).toBeNull();
    });

    // The entry is written under the root's physical path, so a root passed on as the link would
    // trust the home itself.
    it.runIf(process.platform !== 'win32')('compares a root reached through a symlink to the home with its links resolved', async () => {
      const home = folder('real-home');
      folder('real-home', '.git');
      folder('real-home', 'project');
      const homeAlias = path.join(scratch, 'home-alias');
      fs.symlinkSync(home, homeAlias, 'dir');
      expect(await claudeRepositoryRoot(path.join(homeAlias, 'project'), [home])).toBeNull();
    });

    it.runIf(process.platform === 'win32')('compares a home that differs from the root only in letter case as the same folder', async () => {
      const root = folder('repo');
      folder('repo', '.git');
      const home = root.toUpperCase();
      expect(await claudeRepositoryRoot(root, [home])).toBeNull();
    });
  });
});
