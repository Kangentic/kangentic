/**
 * Unit tests for ensureCodexWorktreeTrust() -- pre-approves Codex's
 * per-directory trust in ~/.codex/config.toml.
 *
 * Why this has to exist at all: the screen holds the task's prompt until
 * someone answers it. On codex-cli 0.141.0 accepting recorded only that one
 * worktree, so every task asked again. On 0.177.4 the answer is saved under
 * the main checkout and covers its worktrees, and the first task still stops.
 * The per-invocation `-c` override does not work either; trust is resolved
 * before overrides apply.
 *
 * Mirrors tests/unit/gemini-trust-manager.test.ts, against Codex's TOML
 * shape rather than a JSON map.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// Mock os.homedir() to redirect ~/.codex/* to a temp dir per test
let tmpHome: string;
vi.mock('node:os', async () => {
  const actual = await vi.importActual<typeof import('node:os')>('node:os');
  return {
    ...actual,
    default: { ...actual, homedir: () => tmpHome },
    homedir: () => tmpHome,
  };
});

import {
  ensureCodexWorktreeTrust,
  removeCodexWorktreeTrust,
  readCodexTrustLevel,
} from '../../src/main/agent/adapters/codex';
import { sweepRemovedFolderTrust } from '../../src/main/agent/adapters/codex/trust-manager';

function configPath(): string {
  return path.join(tmpHome, '.codex', 'config.toml');
}

function writeConfig(contents: string): void {
  fs.mkdirSync(path.join(tmpHome, '.codex'), { recursive: true });
  fs.writeFileSync(configPath(), contents);
}

function readConfig(): string {
  return fs.existsSync(configPath()) ? fs.readFileSync(configPath(), 'utf-8') : '';
}

function trustOf(targetPath: string): string | null {
  return readCodexTrustLevel(readConfig().split('\n'), targetPath);
}

// Host-absolute so the resolver's absolutization matches the stored key on
// both Windows and Linux CI.
const PROJECT = path.resolve('/repo');
const WORKTREE = path.join(PROJECT, '.kangentic', 'worktrees', '7');

// codexHomeDir() reads $CODEX_HOME BEFORE falling back to os.homedir(), so
// mocking homedir alone does not sandbox a developer or runner that has the
// variable set - their real config.toml would be read and rewritten. Clear it
// for every test and restore it afterwards.
const originalCodexHome = process.env.CODEX_HOME;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-trust-'));
  delete process.env.CODEX_HOME;
});

afterEach(() => {
  if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = originalCodexHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe('ensureCodexWorktreeTrust', () => {
  it('records trust_level = "trusted" for a new worktree', async () => {
    await ensureCodexWorktreeTrust(WORKTREE);
    expect(trustOf(WORKTREE)).toBe('trusted');
  });

  it('creates config.toml when the user has none', async () => {
    await ensureCodexWorktreeTrust(WORKTREE);
    expect(fs.existsSync(configPath())).toBe(true);
  });

  it('preserves existing content, comments, and unrelated projects', async () => {
    writeConfig([
      '# my settings',
      'model = "gpt-5.5"',
      '',
      "[projects.'/other/project']",
      'trust_level = "trusted"',
      '',
    ].join('\n'));

    await ensureCodexWorktreeTrust(WORKTREE);

    const written = readConfig();
    expect(written).toContain('# my settings');
    expect(written).toContain('model = "gpt-5.5"');
    expect(trustOf('/other/project')).toBe('trusted');
    expect(trustOf(WORKTREE)).toBe('trusted');
  });

  it('never overrides an explicit user decision', async () => {
    for (const level of ['untrusted', 'trusted']) {
      tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-trust-'));
      writeConfig(`[projects.'${WORKTREE}']\ntrust_level = "${level}"\n`);
      await ensureCodexWorktreeTrust(WORKTREE);
      expect(trustOf(WORKTREE)).toBe(level);
      // And never writes a second table for the same path, which would
      // make config.toml unparsable for Codex itself.
      expect(readConfig().match(/\[projects\./g)).toHaveLength(1);
    }
  });

  it('respects a project-level deny for worktrees under it', async () => {
    writeConfig(`[projects.'${PROJECT}']\ntrust_level = "untrusted"\n`);
    await ensureCodexWorktreeTrust(WORKTREE);
    expect(trustOf(WORKTREE)).toBeNull();
  });

  it('still approves when the project root is trusted', async () => {
    writeConfig(`[projects.'${PROJECT}']\ntrust_level = "trusted"\n`);
    await ensureCodexWorktreeTrust(WORKTREE);
    expect(trustOf(WORKTREE)).toBe('trusted');
  });

  it('matches an existing entry stored in another path spelling', async () => {
    // Codex writes these interchangeably: single/double quotes, forward or
    // back slashes, and a \\?\ long-path prefix. A missed match would append
    // a duplicate table for the same directory.
    const forwardSlashed = WORKTREE.replace(/\\/g, '/');
    writeConfig(`[projects."${forwardSlashed}"]\ntrust_level = "untrusted"\n`);
    await ensureCodexWorktreeTrust(WORKTREE);
    expect(readConfig().match(/\[projects\./g)).toHaveLength(1);
    expect(trustOf(WORKTREE)).toBe('untrusted');
  });

  it('is idempotent across repeated spawns', async () => {
    await ensureCodexWorktreeTrust(WORKTREE);
    await ensureCodexWorktreeTrust(WORKTREE);
    expect(readConfig().match(/\[projects\./g)).toHaveLength(1);
  });

  it('appends cleanly to a file with no trailing newline', async () => {
    writeConfig('model = "gpt-5.5"');
    await ensureCodexWorktreeTrust(WORKTREE);
    expect(readConfig()).not.toContain('model = "gpt-5.5"[projects');
    expect(trustOf(WORKTREE)).toBe('trusted');
  });

  it('approves a spawn directly in the project root', async () => {
    await ensureCodexWorktreeTrust(PROJECT);
    expect(trustOf(PROJECT)).toBe('trusted');
  });

  it('writes nothing for a path containing a single quote, rather than emitting an unparsable table', async () => {
    // trust-manager.ts's single-quoted TOML literal cannot represent an
    // embedded single quote (TOML 1.0 section 3.2 - no escaping inside a
    // literal string), and reserializing the user's file as a double-quoted
    // header just to fix this one path is not worth the risk. So the guard
    // skips the write entirely rather than emitting a header Codex itself
    // cannot parse. The failure mode being guarded against is worse than a
    // re-prompt: an unparsable config.toml, not merely a missed trust entry.
    // Mirrors the sibling emitHeaderValue guard already pinned as "Gap 1" in
    // codex-project-relocation.test.ts.
    const apostropheWorktree = path.join(PROJECT, '.kangentic', 'worktrees', "owner's-task");

    await expect(ensureCodexWorktreeTrust(apostropheWorktree)).resolves.toBe('quote_in_path');

    expect(fs.existsSync(configPath())).toBe(false);
  });

  // Sentry DESKTOP-4C: a Codex start stopped at the trust screen, and nothing said whether the entry
  // had been written. The launch report sends these words as `folder_trust`.
  describe('says what the write came to', () => {
    it('written, then already_trusted for a second spawn in the folder', async () => {
      expect(await ensureCodexWorktreeTrust(WORKTREE)).toBe('written');
      expect(await ensureCodexWorktreeTrust(WORKTREE)).toBe('already_trusted');
    });

    // Codex 0.177.4 stops on such a folder too, so this word must not read like the trusted one.
    it('already_untrusted for a folder the user marked untrusted', async () => {
      writeConfig(`[projects.'${WORKTREE}']\ntrust_level = "untrusted"\n`);
      expect(await ensureCodexWorktreeTrust(WORKTREE)).toBe('already_untrusted');
    });

    it('untrusted_root for a worktree of a project the user marked untrusted', async () => {
      writeConfig(`[projects.'${PROJECT}']\ntrust_level = "untrusted"\n`);
      expect(await ensureCodexWorktreeTrust(WORKTREE)).toBe('untrusted_root');
    });

    it('write_failed, without throwing, when the config folder cannot be made', async () => {
      const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      // A regular file where the `.codex` folder must go.
      fs.writeFileSync(path.join(tmpHome, '.codex'), 'not a folder');
      expect(await ensureCodexWorktreeTrust(WORKTREE)).toBe('write_failed');
      logged.mockRestore();
    });
  });
});

describe('removeCodexWorktreeTrust', () => {
  // Kangentic writes one entry per task worktree. Without removal on cleanup the file grows by
  // one dead table per task, forever - one machine had accumulated 473.
  //
  // The shared remove contract (drops the entry, no growth over cycles, other
  // projects untouched, quiet no-op) is the table in
  // adapter-trust-removal.test.ts. What stays here is TOML-specific.
  it('gives back a config that had no trailing newline byte for byte after repeated create/remove cycles', async () => {
    // Ensure writes one blank separator line ahead of each table it appends, and
    // remove takes that line back out with the table. A file that ended without
    // a newline is the one whose original form is recoverable from the result.
    const original = 'model = "gpt-5.5"\n\n[projects.\'/other/project\']\ntrust_level = "trusted"';
    writeConfig(original);
    for (let taskIndex = 0; taskIndex < 25; taskIndex += 1) {
      const worktree = path.join(PROJECT, '.kangentic', 'worktrees', String(taskIndex));
      await ensureCodexWorktreeTrust(worktree);
      await removeCodexWorktreeTrust(worktree);
    }
    expect(readConfig()).toBe(original);
  });

  it('removes the whole table, leaving no stray worktree path behind', async () => {
    await ensureCodexWorktreeTrust(PROJECT);
    await ensureCodexWorktreeTrust(WORKTREE);
    await removeCodexWorktreeTrust(WORKTREE);
    expect(readConfig()).not.toContain('worktrees');
    expect(trustOf(PROJECT)).toBe('trusted');
  });

  it('removes its table after a rewrite to the single-quoted TOML string', async () => {
    writeConfig(`[projects.'${WORKTREE}']\ntrust_level = 'trusted'\n`);
    await removeCodexWorktreeTrust(WORKTREE);
    expect(readConfig()).not.toContain('worktrees');
  });

  it('removes its table when the trust_level line ends in a trailing comment, in either quote', async () => {
    // A user or a TOML-rewriting tool may annotate the line; it is still the
    // sole `trust_level = "trusted"` table Kangentic wrote.
    writeConfig(
      `[projects.'${WORKTREE}']\ntrust_level = "trusted"  # note\n\n`
      + `[projects.'${PROJECT}']\ntrust_level = 'trusted' # kept project\n`,
    );
    await removeCodexWorktreeTrust(WORKTREE);
    expect(readConfig()).not.toContain('worktrees');
    expect(readConfig()).not.toContain('# note');
    expect(trustOf(PROJECT)).toBe('trusted');

    writeConfig(`[projects.'${WORKTREE}']\ntrust_level = 'trusted' # note\n`);
    await removeCodexWorktreeTrust(WORKTREE);
    expect(readConfig()).not.toContain('worktrees');
  });

  it('preserves a table that carries more than trust_level', async () => {
    // Anything else in there came from the user or a future Codex.
    writeConfig(`[projects.'${WORKTREE}']\ntrust_level = "trusted"\nsome_future_key = 42\n`);
    await removeCodexWorktreeTrust(WORKTREE);
    expect(readConfig()).toContain('some_future_key = 42');
    expect(trustOf(WORKTREE)).toBe('trusted');
  });

  it('leaves a config with no project tables untouched', async () => {
    // The table in adapter-trust-removal.test.ts covers no file and another
    // project's table; a file of plain settings is the TOML-shaped case it cannot see.
    writeConfig('model = "gpt-5.5"\n');
    await removeCodexWorktreeTrust(WORKTREE);
    expect(readConfig()).toContain('model = "gpt-5.5"');
  });
});

// The tables left for Kangentic-made folders that went while no removal ran: a
// dev preview's project roots (no removal ever names them) and older worktrees.
describe('sweepRemovedFolderTrust', () => {
  it('drops the trusted tables of Kangentic-made folders that are gone, and nothing else', async () => {
    const gone = path.join(tmpHome, 'repo', '.kangentic', 'worktrees', 'gone');
    const live = path.join(tmpHome, 'repo', '.kangentic', 'worktrees', 'live');
    const preview = path.join(tmpHome, 'checkout', '.kangentic', 'data', 'preview-projects', 'project-1');
    const userFolder = path.join(tmpHome, 'user-folder-gone');
    const deliberate = path.join(tmpHome, 'repo', '.kangentic', 'worktrees', 'untrusted');
    fs.mkdirSync(live, { recursive: true });
    // A preview project's checkout stays; only its project folder went.
    fs.mkdirSync(path.join(tmpHome, 'checkout'), { recursive: true });
    const table = (folder: string, level = 'trusted'): string[] => [`[projects.'${folder}']`, `trust_level = "${level}"`, ''];
    writeConfig(['model = "gpt-5.5"', '', ...table(gone), ...table(live), ...table(preview), ...table(userFolder), ...table(deliberate, 'untrusted')].join('\n'));

    expect(await sweepRemovedFolderTrust()).toBe(2);

    expect(trustOf(gone)).toBeNull();
    expect(trustOf(preview)).toBeNull();
    expect(trustOf(live)).toBe('trusted');
    // Gone, but not Kangentic's.
    expect(trustOf(userFolder)).toBe('trusted');
    // Kangentic's folder, but the user's own answer.
    expect(trustOf(deliberate)).toBe('untrusted');
    expect(readConfig()).toContain('model = "gpt-5.5"');
  });

  it('keeps the table of a gone worktree whose project folder is gone too, as an unmounted drive looks', async () => {
    const worktree = path.join(tmpHome, 'unmounted-project', '.kangentic', 'worktrees', 'task-1');
    writeConfig([`[projects.'${worktree}']`, 'trust_level = "trusted"', ''].join('\n'));
    expect(await sweepRemovedFolderTrust()).toBe(0);
    expect(trustOf(worktree)).toBe('trusted');
  });

  it('drops every gone worktree of one existing project, and counts each', async () => {
    const projectFolder = path.join(tmpHome, 'repo');
    const first = path.join(projectFolder, '.kangentic', 'worktrees', 'gone-1');
    const second = path.join(projectFolder, '.kangentic', 'worktrees', 'gone-2');
    fs.mkdirSync(projectFolder, { recursive: true });
    const table = (folder: string): string[] => [`[projects.'${folder}']`, 'trust_level = "trusted"', ''];
    writeConfig(['model = "gpt-5.5"', '', ...table(first), ...table(second)].join('\n'));
    expect(await sweepRemovedFolderTrust()).toBe(2);
    expect(trustOf(first)).toBeNull();
    expect(trustOf(second)).toBeNull();
    expect(readConfig()).toContain('model = "gpt-5.5"');
  });

  // The sweep looks outside the lock and writes inside it. A spawn that recreates and trusts the
  // worktree in between takes the same lock, so the locked re-check keeps its table.
  it('keeps the table of a worktree recreated between the first look and the locked write', async () => {
    const projectFolder = path.join(tmpHome, 'repo');
    const worktree = path.join(projectFolder, '.kangentic', 'worktrees', 'recreated');
    fs.mkdirSync(projectFolder, { recursive: true });
    writeConfig([`[projects.'${worktree}']`, 'trust_level = "trusted"', ''].join('\n'));
    const lookups = new Map<string, number>();
    const exists = async (folderPath: string): Promise<boolean> => {
      if (!folderPath.replace(/\\/g, '/').includes('/.kangentic/worktrees/')) return fs.existsSync(folderPath);
      const lookup = (lookups.get(folderPath) ?? 0) + 1;
      lookups.set(folderPath, lookup);
      // Absent the first time (gone), present from then on (recreated before the locked write).
      return lookup > 1;
    };

    expect(await sweepRemovedFolderTrust(exists)).toBe(0);

    expect([...lookups.values()]).toEqual([2]);
    expect(trustOf(worktree)).toBe('trusted');
  });

  it('keeps a table whose folder the existence check reports present', async () => {
    const worktree = path.join(tmpHome, 'repo', '.kangentic', 'worktrees', 'unreadable');
    writeConfig([`[projects.'${worktree}']`, 'trust_level = "trusted"', ''].join('\n'));
    expect(await sweepRemovedFolderTrust(async () => true)).toBe(0);
    expect(trustOf(worktree)).toBe('trusted');
  });
});

describe('CODEX_HOME', () => {
  // Kangentic must write trust to the same file Codex reads. Writing to
  // ~/.codex while Codex reads $CODEX_HOME leaves the user prompted on every
  // task with no indication why. It is also what keeps a test run from
  // appending to the developer's real config.
  const originalCodexHome = process.env.CODEX_HOME;
  let altHome: string;

  beforeEach(() => {
    altHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-home-'));
  });

  afterEach(() => {
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
    fs.rmSync(altHome, { recursive: true, force: true });
  });

  it('writes into $CODEX_HOME when it is set', async () => {
    process.env.CODEX_HOME = altHome;
    await ensureCodexWorktreeTrust(WORKTREE);

    const relocated = path.join(altHome, 'config.toml');
    expect(fs.existsSync(relocated)).toBe(true);
    expect(readCodexTrustLevel(fs.readFileSync(relocated, 'utf-8').split('\n'), WORKTREE))
      .toBe('trusted');
    // ...and leaves the default location untouched.
    expect(fs.existsSync(configPath())).toBe(false);
  });

  it('falls back to ~/.codex when CODEX_HOME is unset or blank', async () => {
    process.env.CODEX_HOME = '   ';
    await ensureCodexWorktreeTrust(WORKTREE);
    expect(trustOf(WORKTREE)).toBe('trusted');
  });
});

describe('readCodexTrustLevel', () => {
  it('does not attribute a trust_level from a following table', async () => {
    const lines = [
      `[projects.'${PROJECT}']`,
      '',
      `[projects.'${WORKTREE}']`,
      'trust_level = "trusted"',
    ];
    expect(readCodexTrustLevel(lines, PROJECT)).toBeNull();
    expect(readCodexTrustLevel(lines, WORKTREE)).toBe('trusted');
  });

  it('stops scanning at a non-projects table header', async () => {
    const lines = [
      `[projects.'${PROJECT}']`,
      '',
      '[mcp_servers.kangentic]',
      'trust_level = "trusted"',
    ];
    expect(readCodexTrustLevel(lines, PROJECT)).toBeNull();
  });

  it('returns null for a path with no table', () => {
    expect(readCodexTrustLevel([], PROJECT)).toBeNull();
  });
});
