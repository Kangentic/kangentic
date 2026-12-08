/**
 * Unit tests for ensureLocalIgnores() in src/main/ipc/helpers/project-setup.ts,
 * and the exclude helpers it and the project delete use
 * (src/main/agent/shared/git-exclude.ts).
 *
 * Opening a project used to append three lines to the repository's TRACKED
 * .gitignore on every open and switch, so a user who reverted the edit got it
 * back the next time they looked at the board, and `git status` was never
 * clean. These tests run real git against temp repositories and pin:
 *   - the tracked .gitignore is never written, and `git status` stays clean;
 *   - the three local paths are ignored through `.git/info/exclude`, and a
 *     worktree inherits that;
 *   - a line the user deletes from the exclude block stays deleted;
 *   - `.kangentic/` (which holds the MCP token) stays ignored through its own
 *     `.kangentic/.gitignore` whatever happens to the exclude file.
 *
 * The OpenCode activity plugin entry is added lazily by the OpenCode adapter at
 * spawn time, never here; opencode-hook-manager.test.ts covers that.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { ensureLocalGitExcludes } from '../../src/main/agent/shared/git-exclude';
import {
  ensureLocalIgnores,
  KANGENTIC_FOLDER_GITIGNORE,
  PROJECT_EXCLUDE_MARKER,
  PROJECT_EXCLUDE_PATTERNS,
  removeLocalIgnores,
} from '../../src/main/ipc/helpers/project-setup';

let tempDir: string;
let repoDir: string;

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

/** Run git in `cwd` and return its stdout. Git must be on PATH (CI and dev machines have it). */
function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] });
}

/** Whether git ignores `relativePath` in `cwd` (`git check-ignore` exits 0 when it does). */
function isIgnored(cwd: string, relativePath: string): boolean {
  return spawnSync('git', ['check-ignore', '-q', '--', relativePath], { cwd, env: GIT_ENV }).status === 0;
}

function writeFile(relativePath: string, content: string, root: string = repoDir): void {
  const target = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function excludePath(): string {
  return path.join(repoDir, '.git', 'info', 'exclude');
}

function readExclude(): string {
  return fs.existsSync(excludePath()) ? fs.readFileSync(excludePath(), 'utf-8') : '';
}

function excludeLines(): string[] {
  return readExclude().split('\n').map((line) => line.trim());
}

/** The three local files a project open leaves on disk, MCP token included. */
function writeLocalFiles(root: string = repoDir): void {
  writeFile(path.join('.kangentic', 'mcp-config.json'), '{"token":"secret"}\n', root);
  writeFile('kangentic.local.json', '{}\n', root);
  writeFile(path.join('.claude', 'settings.local.json'), '{}\n', root);
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kangtest-project-setup-'));
  repoDir = path.join(tempDir, 'repo');
  fs.mkdirSync(repoDir);
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('ensureLocalIgnores in a git repository', () => {
  const TEAM_GITIGNORE = 'node_modules/\ndist/\n';

  beforeEach(() => {
    git(repoDir, ['init', '-b', 'main']);
    // The host's global excludes (a Claude Code machine often ignores
    // `**/.claude/settings.local.json`) would hide a miss here.
    git(repoDir, ['config', 'core.excludesFile', path.join(tempDir, 'no-global-excludes')]);
    writeFile('.gitignore', TEAM_GITIGNORE);
    writeFile('README.md', 'readme\n');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'initial']);
  });

  it('leaves the tracked .gitignore untouched and git status clean', async () => {
    writeLocalFiles();

    await ensureLocalIgnores(repoDir);

    expect(fs.readFileSync(path.join(repoDir, '.gitignore'), 'utf-8')).toBe(TEAM_GITIGNORE);
    expect(git(repoDir, ['status', '--porcelain'])).toBe('');
  });

  it('ignores all three local paths', async () => {
    writeLocalFiles();

    await ensureLocalIgnores(repoDir);

    expect(isIgnored(repoDir, path.join('.kangentic', 'mcp-config.json'))).toBe(true);
    expect(isIgnored(repoDir, 'kangentic.local.json')).toBe(true);
    expect(isIgnored(repoDir, '.claude/settings.local.json')).toBe(true);
  });

  it('writes the exclude block once, however often it runs', async () => {
    for (let callIndex = 0; callIndex < 3; callIndex++) {
      await ensureLocalIgnores(repoDir);
    }

    const lines = excludeLines();
    expect(lines.filter((line) => line === PROJECT_EXCLUDE_MARKER)).toHaveLength(1);
    for (const pattern of PROJECT_EXCLUDE_PATTERNS) {
      expect(lines.filter((line) => line === pattern)).toHaveLength(1);
    }
  });

  it('does not re-add a line the user deleted from the block', async () => {
    await ensureLocalIgnores(repoDir);
    const withoutLocalFile = readExclude()
      .split('\n')
      .filter((line) => line.trim() !== 'kangentic.local.json')
      .join('\n');
    fs.writeFileSync(excludePath(), withoutLocalFile);

    await ensureLocalIgnores(repoDir);

    expect(excludeLines()).not.toContain('kangentic.local.json');
    writeLocalFiles();
    expect(git(repoDir, ['status', '--porcelain'])).toContain('kangentic.local.json');
  });

  it('keeps .kangentic/ and its MCP token ignored with every exclude line removed', async () => {
    await ensureLocalIgnores(repoDir);
    fs.writeFileSync(excludePath(), `${PROJECT_EXCLUDE_MARKER}\n`);

    await ensureLocalIgnores(repoDir);

    writeLocalFiles();
    expect(isIgnored(repoDir, path.join('.kangentic', 'mcp-config.json'))).toBe(true);
    expect(git(repoDir, ['status', '--porcelain'])).not.toContain('.kangentic');
  });

  it('rewrites .kangentic/.gitignore when it is missing or changed', async () => {
    const folderIgnore = path.join(repoDir, '.kangentic', '.gitignore');
    await ensureLocalIgnores(repoDir);
    fs.writeFileSync(folderIgnore, 'something else\n');

    await ensureLocalIgnores(repoDir);
    expect(fs.readFileSync(folderIgnore, 'utf-8')).toBe(KANGENTIC_FOLDER_GITIGNORE);

    fs.rmSync(folderIgnore);
    await ensureLocalIgnores(repoDir);
    expect(fs.readFileSync(folderIgnore, 'utf-8')).toBe(KANGENTIC_FOLDER_GITIGNORE);
  });

  it('keeps showing changes to a .claude/settings.local.json the team committed', async () => {
    writeFile(path.join('.claude', 'settings.local.json'), '{}\n');
    git(repoDir, ['add', '.claude/settings.local.json']);
    git(repoDir, ['commit', '-m', 'track settings.local.json']);

    await ensureLocalIgnores(repoDir);
    writeFile(path.join('.claude', 'settings.local.json'), '{"changed":true}\n');

    expect(git(repoDir, ['status', '--porcelain'])).toContain('.claude/settings.local.json');
  });

  it('covers a worktree through the repository common exclude file', async () => {
    await ensureLocalIgnores(repoDir);
    const worktreeDir = path.join(tempDir, 'worktree');
    git(repoDir, ['worktree', 'add', '-b', 'feature', worktreeDir]);

    writeLocalFiles(worktreeDir);

    // The worktree's committed .gitignore lists none of the three, so the
    // common exclude file is the only thing hiding them.
    expect(git(worktreeDir, ['status', '--porcelain'])).toBe('');
    expect(fs.existsSync(path.join(repoDir, '.git', 'worktrees', 'worktree', 'info', 'exclude'))).toBe(false);
  });

  it('keeps lines the exclude file already had', async () => {
    fs.mkdirSync(path.dirname(excludePath()), { recursive: true });
    fs.writeFileSync(excludePath(), '*.secret');

    await ensureLocalIgnores(repoDir);

    const lines = excludeLines();
    expect(lines[0]).toBe('*.secret');
    expect(lines).toContain(PROJECT_EXCLUDE_MARKER);
  });
});

describe('the project exclude block, edge cases', { timeout: 30_000 }, () => {
  const AGENT_PATTERN = '.gemini/settings.json';

  beforeEach(() => {
    git(repoDir, ['init', '-b', 'main']);
    git(repoDir, ['config', 'core.excludesFile', path.join(tempDir, 'no-global-excludes')]);
    writeFile('README.md', 'readme\n');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'initial']);
  });

  function expectProjectBlockOnce(): void {
    const lines = excludeLines();
    expect(lines.filter((line) => line === PROJECT_EXCLUDE_MARKER)).toHaveLength(1);
    for (const pattern of PROJECT_EXCLUDE_PATTERNS) {
      expect(lines.filter((line) => line === pattern)).toHaveLength(1);
    }
  }

  it('writes the block back once when the user deleted the marker and the patterns', async () => {
    await ensureLocalIgnores(repoDir);
    fs.writeFileSync(excludePath(), '*.secret\n');

    await ensureLocalIgnores(repoDir);
    await ensureLocalIgnores(repoDir);

    expectProjectBlockOnce();
    expect(excludeLines()).toContain('*.secret');
  });

  it('seeds the project block into a file that already holds the agent marker and an agent pattern', async () => {
    ensureLocalGitExcludes(repoDir, [AGENT_PATTERN]);
    expect(readExclude()).toContain('# kangentic:');

    await ensureLocalIgnores(repoDir);

    expectProjectBlockOnce();
    expect(excludeLines()).toContain(AGENT_PATTERN);
  });

  it('writes a worktree path into the common exclude file, never a per-worktree one', async () => {
    const worktreeDir = path.join(tempDir, 'worktree');
    git(repoDir, ['worktree', 'add', '-b', 'feature', worktreeDir]);

    await ensureLocalIgnores(worktreeDir);

    expectProjectBlockOnce();
    expect(fs.existsSync(path.join(repoDir, '.git', 'worktrees', 'worktree', 'info', 'exclude'))).toBe(false);
  });

  it('removeLocalIgnores keeps the user\'s own copy of a pattern outside the block', async () => {
    fs.mkdirSync(path.dirname(excludePath()), { recursive: true });
    fs.writeFileSync(excludePath(), 'kangentic.local.json\n*.secret\n');
    await ensureLocalIgnores(repoDir);

    removeLocalIgnores(repoDir);

    expect(readExclude()).toBe('kangentic.local.json\n*.secret\n');
  });

  it('removeLocalIgnores leaves agent lines that follow the block', async () => {
    await ensureLocalIgnores(repoDir);
    ensureLocalGitExcludes(repoDir, [AGENT_PATTERN]);

    removeLocalIgnores(repoDir);

    const lines = excludeLines();
    expect(lines).not.toContain(PROJECT_EXCLUDE_MARKER);
    for (const pattern of PROJECT_EXCLUDE_PATTERNS) {
      expect(lines).not.toContain(pattern);
    }
    expect(lines).toContain(AGENT_PATTERN);
  });

  it('removeLocalIgnores leaves a file with no block byte-identical and creates none', () => {
    fs.mkdirSync(path.dirname(excludePath()), { recursive: true });
    fs.writeFileSync(excludePath(), '*.secret');

    removeLocalIgnores(repoDir);

    expect(readExclude()).toBe('*.secret');

    fs.rmSync(excludePath());
    removeLocalIgnores(repoDir);
    expect(fs.existsSync(excludePath())).toBe(false);
  });

  it('treats a CRLF exclude file as already seeded and removes its block cleanly', async () => {
    fs.mkdirSync(path.dirname(excludePath()), { recursive: true });
    const crlfBlock = [PROJECT_EXCLUDE_MARKER, ...PROJECT_EXCLUDE_PATTERNS].map((line) => `${line}\r\n`).join('');
    fs.writeFileSync(excludePath(), `*.secret\r\n${crlfBlock}`);

    await ensureLocalIgnores(repoDir);
    expect(readExclude()).toBe(`*.secret\r\n${crlfBlock}`);

    removeLocalIgnores(repoDir);
    expect(readExclude()).toBe('*.secret\r\n');
  });

  it('does not throw and writes no marker when the exclude path cannot be read as a file', async () => {
    fs.rmSync(excludePath(), { force: true });
    fs.mkdirSync(excludePath(), { recursive: true });
    // Reading a directory fails (EISDIR) on every platform git runs on; guard the premise anyway.
    let readFails = false;
    try {
      fs.readFileSync(excludePath(), 'utf-8');
    } catch {
      readFails = true;
    }
    if (!readFails) return;

    await expect(ensureLocalIgnores(repoDir)).resolves.toBeUndefined();
    expect(() => ensureLocalGitExcludes(repoDir, [AGENT_PATTERN])).not.toThrow();

    expect(fs.statSync(excludePath()).isDirectory()).toBe(true);
    expect(fs.readdirSync(excludePath())).toEqual([]);
    expect(fs.readFileSync(path.join(repoDir, '.kangentic', '.gitignore'), 'utf-8')).toBe(KANGENTIC_FOLDER_GITIGNORE);
  });
});

describe('ensureLocalIgnores outside a git repository', () => {
  it('writes .kangentic/.gitignore and nothing git-related', async () => {
    await ensureLocalIgnores(repoDir);

    expect(fs.readFileSync(path.join(repoDir, '.kangentic', '.gitignore'), 'utf-8')).toBe(KANGENTIC_FOLDER_GITIGNORE);
    expect(fs.existsSync(path.join(repoDir, '.gitignore'))).toBe(false);
    expect(fs.existsSync(path.join(repoDir, '.git'))).toBe(false);
  });

  it('never rejects when the project folder is gone, and does not recreate it', async () => {
    const missingProject = path.join(tempDir, 'missing', 'project');

    await expect(ensureLocalIgnores(missingProject)).resolves.toBeUndefined();

    expect(fs.existsSync(path.join(tempDir, 'missing'))).toBe(false);
  });
});

describe('removeLocalIgnores, as a project delete uses it', () => {
  it('removes Kangentic block lines and keeps the rest of the exclude file', async () => {
    git(repoDir, ['init', '-b', 'main']);
    fs.mkdirSync(path.dirname(excludePath()), { recursive: true });
    fs.writeFileSync(excludePath(), '*.secret\n');
    await ensureLocalIgnores(repoDir);

    removeLocalIgnores(repoDir);

    expect(readExclude()).toBe('*.secret\n');
  });

  it('does nothing outside a git repository', () => {
    expect(() => removeLocalIgnores(repoDir)).not.toThrow();
    expect(fs.existsSync(path.join(repoDir, '.git'))).toBe(false);
  });
});
