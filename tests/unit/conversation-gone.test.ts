/**
 * `proveClaudeConversationGone` directly: the proof that Claude can no longer
 * resume a conversation. It answers true only when the transcript is gone from
 * every place Claude could look, and false on anything short of proof, which
 * resumes exactly as before.
 *
 * Layout used below (all under one mkdtemp folder):
 *
 *  - `claude-projects/` stands in for `~/.claude/projects`, the root derived
 *    from the reported path. It holds one folder per project.
 *  - `home/` is what `os.homedir()` returns, so the readers' locator
 *    (`resolveClaudeTranscriptFile`) looks under `home/.claude/projects/`, a
 *    root that is deliberately NOT the one derived from the reported path.
 *  - The home Claude runs in is `home/.claude` too, unless a case points
 *    `CLAUDE_CONFIG_DIR` somewhere else (`runInAnEmptyInheritedHome`). The
 *    locator cases do, or the search of the running home would answer first.
 *
 * The negative cases end with a control that removes the thing that made them
 * negative and expects true, so a false never comes from another step.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { claudeRunningHomeMayHold, proveClaudeConversationGone } from '../../src/main/agent/adapters/claude/conversation-gone';
import { ClaudeAdapter } from '../../src/main/agent/adapters/claude/claude-adapter';
import type { CliPlace } from '../../src/main/agent/shared/cli-target';
import { locateClaudeTranscriptFile } from '../../src/main/agent/adapters/claude/transcript-parser';
import {
  clearClaudeTranscriptLocatorCacheForTests,
  resolveClaudeTranscriptFile,
} from '../../src/main/agent/adapters/claude/transcript-locator';
import { isConfirmedMissing } from '../../src/main/agent/shared/confirmed-missing';

const AGENT_SESSION_ID = '935a5611-0f79-4f34-a5ea-62f2a4bd7894';
const OTHER_SESSION_ID = 'aaaaaaaa-0000-4000-8000-000000000000';
const TRANSCRIPT_FILE_NAME = `${AGENT_SESSION_ID}.jsonl`;
const TRANSCRIPT_BODY = '{"type":"user"}\n';

let workDir: string;
let tempHome: string;
/** Stands in for `~/.claude/projects`: the root the folder scan reads. */
let projectsRoot: string;
/** Absolute, names this conversation's file, and the file is not on disk. */
let reportedPath: string;
let cwd: string;

beforeEach(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-conversation-gone-'));
  tempHome = path.join(workDir, 'home');
  fs.mkdirSync(tempHome, { recursive: true });
  projectsRoot = path.join(workDir, 'claude-projects');
  fs.mkdirSync(projectsRoot, { recursive: true });
  reportedPath = path.join(projectsRoot, '-work-project', TRANSCRIPT_FILE_NAME);
  cwd = path.join(workDir, 'work-project');
  // Every case runs against a temp home, so the real ~/.claude never decides one.
  vi.spyOn(os, 'homedir').mockReturnValue(tempHome);
  // `claudeHomeDir()` reads `os` through a namespace import, which a spy reaches only once it is synced.
  syncBuiltinESMExports();
});

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  vi.unstubAllEnvs();
  clearClaudeTranscriptLocatorCacheForTests();
  fs.rmSync(workDir, { recursive: true, force: true });
});

async function prove(reportedPaths: ReadonlyArray<string> = [reportedPath]): Promise<boolean> {
  return (await answer(reportedPaths)).gone;
}

/** The whole answer: whether the conversation is gone and, when that is not proven, which step refused. */
function answer(reportedPaths: ReadonlyArray<string> = [reportedPath], place: CliPlace | null = null) {
  return proveClaudeConversationGone({ agentSessionId: AGENT_SESSION_ID, reportedPaths, cwd, place });
}

function writeTranscript(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, TRANSCRIPT_BODY, 'utf8');
}

/** Claude runs in a home that holds nothing, so a file under `home/.claude` is one only the readers find. */
function runInAnEmptyInheritedHome(): void {
  const inheritedHome = path.join(workDir, 'inherited-home');
  fs.mkdirSync(path.join(inheritedHome, 'projects', '-other-project'), { recursive: true });
  vi.stubEnv('CLAUDE_CONFIG_DIR', inheritedHome);
}

describe('proveClaudeConversationGone - the baseline the negative cases flip', () => {
  it('is true when the reported file is gone and no project folder holds it', async () => {
    await expect(prove()).resolves.toBe(true);
  });

  it('is true with sibling project folders that do not hold the file', async () => {
    fs.mkdirSync(path.join(projectsRoot, '-work-project-renamed'));
    fs.mkdirSync(path.join(projectsRoot, '-other-project'));
    await expect(prove()).resolves.toBe(true);
  });

  it('is true with a stray non-folder entry in the projects root', async () => {
    // Only folders can hold a transcript. A loose file (a stray marker, an
    // editor backup) must not block the proof.
    fs.writeFileSync(path.join(projectsRoot, 'notes.txt'), 'stray', 'utf8');
    await expect(prove()).resolves.toBe(true);
  });

  it('is false with no reported paths at all', async () => {
    await expect(prove([])).resolves.toBe(false);
  });
});

describe('proveClaudeConversationGone - the cwd locator path', () => {
  beforeEach(runInAnEmptyInheritedHome);

  it('is false when the locator path for the cwd exists while the reported path is gone', async () => {
    // The adapter itself would look here first. A file at this path means the
    // conversation resumes, whatever the reported path says.
    const locatorPath = locateClaudeTranscriptFile(AGENT_SESSION_ID, cwd);
    expect(locatorPath.startsWith(tempHome)).toBe(true);
    // The locator's projects root is neither root the proof searches itself, so
    // neither search can be what answers false.
    expect(path.dirname(path.dirname(locatorPath))).not.toBe(projectsRoot);
    writeTranscript(locatorPath);
    expect(fs.existsSync(reportedPath)).toBe(false);

    await expect(answer()).resolves.toEqual({ gone: false, refusedBy: 'other_home' });

    // Control: with the locator's file removed the same call proves it gone.
    fs.rmSync(locatorPath);
    await expect(prove()).resolves.toBe(true);
  });
});

describe('proveClaudeConversationGone - the path every reader opens', () => {
  // The readers find a conversation wherever Claude wrote it
  // (transcript-locator.ts): a resume from another folder keeps appending to
  // the file under the folder it started in. Each file below sits under
  // `home/.claude`, which neither search reads while Claude runs in another
  // home, so only the readers' step can answer.
  beforeEach(runInAnEmptyInheritedHome);

  it('is false when the conversation is under a parent folder of the cwd', async () => {
    const projectRoot = path.join(workDir, 'project');
    const worktreeCwd = path.join(projectRoot, '.kangentic', 'worktrees', '918');
    const rootFile = locateClaudeTranscriptFile(AGENT_SESSION_ID, projectRoot);
    writeTranscript(rootFile);
    const answerFromWorktree = () => proveClaudeConversationGone({
      agentSessionId: AGENT_SESSION_ID, reportedPaths: [reportedPath], cwd: worktreeCwd,
    });

    await expect(answerFromWorktree()).resolves.toEqual({ gone: false, refusedBy: 'other_home' });

    // Control: with the root's file removed the conversation is gone.
    fs.rmSync(rootFile);
    await expect(answerFromWorktree()).resolves.toEqual({ gone: true });
  });

  it('is false when the conversation is under an unrelated folder of the home projects root', async () => {
    const elsewhere = locateClaudeTranscriptFile(AGENT_SESSION_ID, path.join(workDir, 'unrelated', 'folder'));
    writeTranscript(elsewhere);

    await expect(answer()).resolves.toEqual({ gone: false, refusedBy: 'other_home' });

    fs.rmSync(elsewhere);
    await expect(prove()).resolves.toBe(true);
  });

  it('is true for a file that is truly gone, though the readers found it there earlier', async () => {
    // The readers' cache remembers where it found the file. A deleted file must
    // not stay "found": a false gone would only resume, but a false present
    // here would never let a gone conversation start over.
    const elsewhere = locateClaudeTranscriptFile(AGENT_SESSION_ID, path.join(workDir, 'unrelated', 'folder'));
    writeTranscript(elsewhere);
    await expect(resolveClaudeTranscriptFile({ agentSessionId: AGENT_SESSION_ID, cwd })).resolves.toBe(elsewhere);

    fs.rmSync(elsewhere);
    await expect(prove()).resolves.toBe(true);
  });
});

describe('proveClaudeConversationGone - the folder scan batches', () => {
  // The scan stats 32 folders at a time. 70 folders is three batches (32, 32,
  // 6), and the positions below sit on both sides of each batch boundary.
  const FOLDER_COUNT = 70;
  const LAST_POSITION = FOLDER_COUNT - 1;

  /** Creates the folders and returns their names in the order the scan lists them. */
  function createSiblingFolders(): string[] {
    for (let index = 0; index < FOLDER_COUNT; index++) {
      fs.mkdirSync(path.join(projectsRoot, `-sibling-${String(index).padStart(3, '0')}`));
    }
    // readdir order is the OS's (hash order on ext4), so position in the scan
    // comes from the listing itself, never from the folder names.
    const listing = fs.readdirSync(projectsRoot);
    expect(listing).toHaveLength(FOLDER_COUNT);
    return listing;
  }

  it('is true when the file is in none of the folders', async () => {
    createSiblingFolders();
    await expect(prove()).resolves.toBe(true);
  });

  it.each([0, 31, 32, 63, 64, LAST_POSITION])(
    'is false when the only copy sits at scan position %i of 70 project folders',
    async (position) => {
      const listing = createSiblingFolders();
      const holder = path.join(projectsRoot, listing[position], TRANSCRIPT_FILE_NAME);
      writeTranscript(holder);

      await expect(prove()).resolves.toBe(false);

      // Control: with the file removed the same 70 folders prove it gone.
      fs.rmSync(holder);
      await expect(prove()).resolves.toBe(true);
    },
  );
});

describe('proveClaudeConversationGone - a symlinked or junctioned project folder', () => {
  it('is false when a linked project folder holds the file', async () => {
    // A user who moved their project folders elsewhere and linked them back in.
    // The directory entry of a link reads as a link, not as a directory, and the
    // stat of the file inside follows it. The target sits outside the projects
    // root, so the only way the scan sees the file is through the link.
    const linkTarget = path.join(workDir, 'moved-project-folder');
    fs.mkdirSync(linkTarget);
    const holder = path.join(linkTarget, TRANSCRIPT_FILE_NAME);
    fs.writeFileSync(holder, TRANSCRIPT_BODY, 'utf8');
    const linkPath = path.join(projectsRoot, '-linked-project');
    // 'junction' needs no privilege on Windows and is ignored on POSIX, where
    // this makes an ordinary symlink.
    fs.symlinkSync(linkTarget, linkPath, 'junction');

    const linkEntry = fs.readdirSync(projectsRoot, { withFileTypes: true }).find((entry) => entry.name === '-linked-project');
    expect(linkEntry?.isSymbolicLink()).toBe(true);
    expect(linkEntry?.isDirectory()).toBe(false);

    await expect(prove()).resolves.toBe(false);

    // Control: the link is still there, but empty, so the conversation is gone.
    fs.rmSync(holder);
    await expect(prove()).resolves.toBe(true);
  });
});

describe('proveClaudeConversationGone - a symlinked entry whose target is not a folder', () => {
  // Creating a real file symlink needs a privilege on Windows, and the errno
  // looking inside a file gives differs by platform (ENOTDIR on POSIX). So the
  // listing and the errno are stubbed, over real files and folders: the
  // `readdir` of the projects root reports the named entry as a symlink, and the
  // `stat` of a path under it answers what a POSIX kernel answers.
  const LINK_NAME = '-linked-entry';

  function errnoError(code: string): NodeJS.ErrnoException {
    return Object.assign(new Error(`${code}: stubbed by the test`), { code });
  }

  /** Reports the entry called `name` in the projects root as a symlink, not as what it is. */
  function listEntryAsSymlink(name: string): void {
    const realReaddir = fs.promises.readdir.bind(fs.promises) as (...args: unknown[]) => Promise<unknown[]>;
    vi.spyOn(fs.promises, 'readdir').mockImplementation((async (...args: unknown[]) => {
      const entries = await realReaddir(...args);
      if (path.resolve(String(args[0])) !== path.resolve(projectsRoot)) return entries;
      return entries.map((entry) => ((entry as fs.Dirent).name === name
        ? { name, isDirectory: () => false, isSymbolicLink: () => true }
        : entry));
    }) as unknown as typeof fs.promises.readdir);
  }

  /** Makes the `stat` of each listed path fail with the given error, and every other stat real. */
  function failStatOf(failures: ReadonlyMap<string, NodeJS.ErrnoException>): void {
    const realStat = fs.promises.stat.bind(fs.promises) as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(fs.promises, 'stat').mockImplementation((async (...args: unknown[]) => {
      const failure = failures.get(path.resolve(String(args[0])));
      if (failure) throw failure;
      return realStat(...args);
    }) as unknown as typeof fs.promises.stat);
  }

  it('is true when a linked entry points at a file, which can hold no transcript', async () => {
    // A stray file standing in the projects root, listed as the link to it.
    const linkPath = path.join(projectsRoot, LINK_NAME);
    fs.writeFileSync(linkPath, 'not a folder', 'utf8');
    const insideLink = path.join(linkPath, TRANSCRIPT_FILE_NAME);
    listEntryAsSymlink(LINK_NAME);
    failStatOf(new Map([[path.resolve(insideLink), errnoError('ENOTDIR')]]));

    // The premise: looking inside the link fails, and that is not proof of
    // absence. Searched, it would keep every conversation of the profile from
    // ever counting as gone.
    await expect(fs.promises.stat(insideLink)).rejects.toMatchObject({ code: 'ENOTDIR' });
    await expect(isConfirmedMissing(insideLink)).resolves.toBe(false);
    const listed = await fs.promises.readdir(projectsRoot, { withFileTypes: true });
    const linkEntry = listed.find((entry) => entry.name === LINK_NAME);
    expect(linkEntry?.isSymbolicLink()).toBe(true);
    expect((await fs.promises.stat(linkPath)).isDirectory()).toBe(false);

    await expect(prove()).resolves.toBe(true);
  });

  it('is false when a linked entry points at a folder that holds the file', async () => {
    // The same stubbed listing over a real folder: the stat of the entry says
    // it is a folder, so it is searched like any project folder.
    const folderPath = path.join(projectsRoot, LINK_NAME);
    const holder = path.join(folderPath, TRANSCRIPT_FILE_NAME);
    writeTranscript(holder);
    listEntryAsSymlink(LINK_NAME);

    await expect(prove()).resolves.toBe(false);

    // Control: the same link, now empty, proves the conversation gone.
    fs.rmSync(holder);
    await expect(prove()).resolves.toBe(true);
  });

  it('is false when a linked entry cannot be statted and cannot be searched either', async () => {
    // Not knowing what the link is must not read as "not a folder": the entry
    // stays in the scan, and a permission error inside it is not proof.
    const linkPath = path.join(projectsRoot, LINK_NAME);
    fs.writeFileSync(linkPath, 'not a folder', 'utf8');
    listEntryAsSymlink(LINK_NAME);
    failStatOf(new Map([
      [path.resolve(linkPath), errnoError('EACCES')],
      [path.resolve(linkPath, TRANSCRIPT_FILE_NAME), errnoError('EACCES')],
    ]));

    await expect(prove()).resolves.toBe(false);
  });
});

describe('proveClaudeConversationGone - only an absolute reported path names a file', () => {
  // A relative path would resolve against Kangentic's own working folder, which
  // has nothing to do with where Claude wrote the transcript. Bare and one-level
  // paths make the projects root resolve to that working folder (a readable
  // folder holding no such file), so they would read as gone if a relative path
  // were accepted.
  it.each([
    ['a bare file name', TRANSCRIPT_FILE_NAME],
    ['one folder deep', path.join('-work-project', TRANSCRIPT_FILE_NAME)],
    ['two folders deep', path.join('some', 'dir', TRANSCRIPT_FILE_NAME)],
  ])('is false for a relative reported path (%s)', async (_label, relativePath) => {
    expect(path.isAbsolute(relativePath)).toBe(false);
    await expect(prove([relativePath])).resolves.toBe(false);
  });

  it('does not let a relative path hide an absolute one that exists', async () => {
    writeTranscript(reportedPath);
    await expect(prove([TRANSCRIPT_FILE_NAME, reportedPath])).resolves.toBe(false);
  });

  it('is false when the only absolute path names another conversation (a record from before a /clear fork)', async () => {
    const otherConversationPath = path.join(projectsRoot, '-work-project', `${OTHER_SESSION_ID}.jsonl`);
    await expect(prove([otherConversationPath])).resolves.toBe(false);
  });

  it('skips a path that names another conversation and judges the one that names this one', async () => {
    const otherConversationPath = path.join(projectsRoot, '-work-project', `${OTHER_SESSION_ID}.jsonl`);
    await expect(prove([otherConversationPath, reportedPath])).resolves.toBe(true);
  });
});

/**
 * Sentry DESKTOP-7D, GitHub #1269: a conversation last ran on an added account and
 * was resumed on the default login, where Claude found nothing. The proof refused,
 * so every Resume ran the same `--resume`.
 *
 * `tempHome/.claude` is the home Claude runs in here, unless a case names another
 * one through `CLAUDE_CONFIG_DIR`, as an inherited variable does.
 */
describe('proveClaudeConversationGone - the home the resume runs in', () => {
  let runningRoot: string;
  let accountFolder: string;
  /** What an added account's session reported: `<account folder>/projects/<slug>/<id>.jsonl`. */
  let accountPath: string;

  beforeEach(() => {
    runningRoot = path.join(tempHome, '.claude', 'projects');
    fs.mkdirSync(path.join(runningRoot, '-other-project'), { recursive: true });
    accountFolder = path.join(workDir, 'accounts', 'claude', '2');
    accountPath = path.join(accountFolder, 'projects', '-work-project', TRANSCRIPT_FILE_NAME);
  });

  it('is gone when the recorded account folder no longer exists and the running home holds nothing', async () => {
    expect(fs.existsSync(accountFolder)).toBe(false);
    await expect(answer([accountPath])).resolves.toEqual({ gone: true });
  });

  it('is gone when the account folder is there and its projects link leads nowhere', async () => {
    fs.mkdirSync(accountFolder, { recursive: true });
    const formerHome = path.join(workDir, 'former-home');
    fs.mkdirSync(path.join(formerHome, 'projects'), { recursive: true });
    fs.symlinkSync(path.join(formerHome, 'projects'), path.join(accountFolder, 'projects'), 'junction');
    fs.rmSync(formerHome, { recursive: true, force: true });
    expect(fs.lstatSync(path.join(accountFolder, 'projects')).isSymbolicLink()).toBe(true);

    await expect(answer([accountPath])).resolves.toEqual({ gone: true });
  });

  it('is not gone while the running home holds it under any folder', async () => {
    const held = path.join(runningRoot, '-work-project-renamed', TRANSCRIPT_FILE_NAME);
    writeTranscript(held);
    await expect(answer([accountPath])).resolves.toEqual({ gone: false, refusedBy: 'running_home' });

    fs.rmSync(held);
    await expect(answer([accountPath])).resolves.toEqual({ gone: true });
  });

  it('says another home when only ~/.claude holds it and Claude now runs in an inherited home', async () => {
    const inheritedHome = path.join(workDir, 'inherited-home');
    fs.mkdirSync(path.join(inheritedHome, 'projects', '-other-project'), { recursive: true });
    vi.stubEnv('CLAUDE_CONFIG_DIR', inheritedHome);
    const leftBehind = path.join(runningRoot, '-work-project', TRANSCRIPT_FILE_NAME);
    writeTranscript(leftBehind);

    await expect(answer([accountPath])).resolves.toEqual({ gone: false, refusedBy: 'other_home' });

    fs.rmSync(leftBehind);
    await expect(answer([accountPath])).resolves.toEqual({ gone: true });
  });

  it('says another home when the recorded account holds it under a renamed folder and nowhere else does', async () => {
    const held = path.join(accountFolder, 'projects', '-work-project-renamed', TRANSCRIPT_FILE_NAME);
    writeTranscript(held);
    fs.rmSync(accountPath, { force: true });

    await expect(answer([accountPath])).resolves.toEqual({ gone: false, refusedBy: 'other_home' });

    fs.rmSync(held);
    await expect(answer([accountPath])).resolves.toEqual({ gone: true });
  });

  it('searches an inherited home, where the readers do not look', async () => {
    const inheritedHome = path.join(workDir, 'inherited-home');
    writeTranscript(path.join(inheritedHome, 'projects', '-work-project-renamed', TRANSCRIPT_FILE_NAME));
    vi.stubEnv('CLAUDE_CONFIG_DIR', inheritedHome);

    // The recorded root is readable and empty, so without a search of the running home this reads as gone.
    await expect(answer()).resolves.toEqual({ gone: false, refusedBy: 'running_home' });
  });

  it('is not proof when neither the recorded root nor the running home is there', async () => {
    fs.rmSync(path.join(tempHome, '.claude'), { recursive: true, force: true });
    await expect(answer([accountPath])).resolves.toEqual({ gone: false, refusedBy: 'no_root' });
  });

  it.each(['the recorded root', 'the running home'])('is not proof when %s fails to open for anything but ENOENT', async (which) => {
    const unreadable = which === 'the running home' ? runningRoot : path.dirname(path.dirname(accountPath));
    const realStat = fs.promises.stat.bind(fs.promises) as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(fs.promises, 'stat').mockImplementation((async (...args: unknown[]) => {
      if (path.resolve(String(args[0])) === unreadable) throw Object.assign(new Error('EACCES: stubbed by the test'), { code: 'EACCES' });
      return realStat(...args);
    }) as unknown as typeof fs.promises.stat);

    await expect(answer([accountPath])).resolves.toEqual({ gone: false, refusedBy: 'root_unreadable' });
  });

  it('names no usable path and a recorded file that is there as their own reasons', async () => {
    await expect(answer([])).resolves.toEqual({ gone: false, refusedBy: 'no_path' });
    writeTranscript(accountPath);
    await expect(answer([accountPath])).resolves.toEqual({ gone: false, refusedBy: 'recorded_path' });
  });

  it.runIf(process.platform === 'win32')('is not proof for a Linux path, which names no file on Windows', async () => {
    const linuxPath = `/home/dev/.claude/projects/-home-dev-app/${TRANSCRIPT_FILE_NAME}`;
    await expect(answer([linuxPath])).resolves.toEqual({ gone: false, refusedBy: 'no_path' });
  });

  // A WSL place exists only on Windows: on another platform its share rewrite makes a path that names no file.
  it.runIf(process.platform === 'win32')('is not proof for a distro whose recorded root is missing: its own CLAUDE_CONFIG_DIR is not known here', async () => {
    const homeUnc = path.join(workDir, 'distro-home');
    fs.mkdirSync(path.join(homeUnc, '.claude', 'projects', '-other-project'), { recursive: true });
    const place: CliPlace = {
      kind: 'wsl',
      distro: 'Ubuntu',
      facts: { distro: 'Ubuntu', homeLinux: '/home/dev', homeUnc, uncRoot: workDir, interactivePath: '', env: {}, networkingMode: 'unknown' },
    };
    // The running home is there and empty, and that alone decides nothing in a distro.
    await expect(answer([accountPath], place)).resolves.toEqual({ gone: false, refusedBy: 'no_root' });
  });
});

/** What a launch whose agent was never seen asks before it is marked as having made no conversation. */
describe('claudeRunningHomeMayHold', () => {
  let projects: string;

  beforeEach(() => {
    const inheritedHome = path.join(workDir, 'inherited-home');
    vi.stubEnv('CLAUDE_CONFIG_DIR', inheritedHome);
    projects = path.join(inheritedHome, 'projects');
  });

  const mayHold = (place: CliPlace | null = null) => claudeRunningHomeMayHold(AGENT_SESSION_ID, place);
  const distro: CliPlace = {
    kind: 'wsl',
    distro: 'Ubuntu',
    facts: { distro: 'Ubuntu', homeLinux: '/home/dev', homeUnc: '/mnt/none', uncRoot: '/mnt/none', interactivePath: '', env: {}, networkingMode: 'unknown' },
  };

  it('is true when a project folder of the inherited home holds the conversation', async () => {
    writeTranscript(path.join(projects, '-any-project', TRANSCRIPT_FILE_NAME));
    await expect(mayHold()).resolves.toBe(true);
    await expect(new ClaudeAdapter().runningHomeMayHoldConversation(AGENT_SESSION_ID)).resolves.toBe(true);
  });

  it('is false when the projects folder holds other conversations only', async () => {
    writeTranscript(path.join(projects, '-any-project', `${OTHER_SESSION_ID}.jsonl`));
    await expect(mayHold()).resolves.toBe(false);
  });

  it('is false when the home has no projects folder, as before a first launch', async () => {
    expect(fs.existsSync(projects)).toBe(false);
    await expect(mayHold()).resolves.toBe(false);
  });

  it('is true when the projects folder cannot be listed', async () => {
    // A file where the folder should be: there, and not one that can be searched.
    fs.mkdirSync(path.dirname(projects), { recursive: true });
    fs.writeFileSync(projects, 'not a folder', 'utf8');
    await expect(mayHold()).resolves.toBe(true);
  });

  it('is true when a project folder cannot be read', async () => {
    fs.mkdirSync(path.join(projects, '-locked-project'), { recursive: true });
    const inside = path.join(projects, '-locked-project', TRANSCRIPT_FILE_NAME);
    const realStat = fs.promises.stat.bind(fs.promises) as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(fs.promises, 'stat').mockImplementation((async (...args: unknown[]) => {
      if (path.resolve(String(args[0])) === inside) throw Object.assign(new Error('EACCES: stubbed by the test'), { code: 'EACCES' });
      return realStat(...args);
    }) as unknown as typeof fs.promises.stat);
    await expect(mayHold()).resolves.toBe(true);
  });

  it('is false for a WSL place, without touching the disk', async () => {
    writeTranscript(path.join(projects, '-any-project', TRANSCRIPT_FILE_NAME));
    const stat = vi.spyOn(fs.promises, 'stat');
    const readdir = vi.spyOn(fs.promises, 'readdir');
    await expect(mayHold(distro)).resolves.toBe(false);
    await expect(new ClaudeAdapter().runningHomeMayHoldConversation(AGENT_SESSION_ID, distro)).resolves.toBe(false);
    expect(stat).not.toHaveBeenCalled();
    expect(readdir).not.toHaveBeenCalled();
  });
});
