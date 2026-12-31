/**
 * sanitizeDeep (scripts/lib/demo-sanitizer.js) is the walk both transcript writers run before
 * the leak check: capture-agent-scrollback.js --transcript-out at record time, and
 * scripts/backfill-demo-transcripts.mjs for a recording already on disk. A transcript carries the
 * identity in tool inputs, tool results, and file paths the agent quotes, at any depth, so the
 * walk has to reach every string. The rewrite itself is buildSanitizer's and is driven by the
 * recording machine's own home and user name, so it is stood in for here by a fake that rewrites
 * one marker; what this pins is the walk.
 */
import { describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import os from 'node:os';
import { DEMO_SCENE_PROJECTS, DEMO_SSH_HOSTS } from '../captures/helpers/demo-dataset';

interface DistroIdentity {
  user: string;
  host: string;
  home: string;
  homeUnc: string;
  linuxCwd: string;
}

const require = createRequire(import.meta.url);
const { sanitizeDeep, stripAccountLinks, buildSanitizer, HOST_IDENTITY } = require('../../scripts/lib/demo-sanitizer.js') as {
  sanitizeDeep: (value: unknown, sanitizer: { apply: (text: string) => string }) => unknown;
  stripAccountLinks: (text: string) => string;
  HOST_IDENTITY: { user: string; host: string; home: string };
  buildSanitizer: (options: { project: string; cwd: string; wsl?: DistroIdentity | null; demoPath?: string | null; claudeConfigDir?: string | null }) => { apply: (text: string) => string; assertClean: (text: string, label: string) => void };
};

describe('a capture in a WSL distro', () => {
  // A distro whose user and host are not the recording machine's, so what rewrites them is the
  // distro identity and not the Windows one.
  const identity: DistroIdentity = {
    user: 'someone',
    host: 'somebox',
    home: '/home/someone',
    homeUnc: '\\\\wsl.localhost\\Distro\\home\\someone',
    linuxCwd: '/home/someone/redis',
  };
  const sanitizer = buildSanitizer({ project: 'redis', cwd: '\\\\wsl.localhost\\Distro\\home\\someone\\redis', wsl: identity, demoPath: '/home/dev/redis' });

  it('turns the clone into the host folder and the distro into the sample host', () => {
    expect(sanitizer.apply('cd /home/someone/redis/.kangentic/worktrees/one; git log')).toBe('cd /home/dev/redis/.kangentic/worktrees/one; git log');
    expect(sanitizer.apply('someone@somebox:~/redis$ ls /home/someone/.claude')).toBe('dev@build-box:~/redis$ ls /home/dev/.claude');
    // A path the terminal wrapped mid-word is one path again.
    expect(sanitizer.apply('/home/some\x1b[1Cone/redis/src')).toBe('/home/dev/redis/src');
    expect(() => sanitizer.assertClean(sanitizer.apply('/home/someone/redis on somebox'), 'frame')).not.toThrow();
  });

  it('needs the host folder it stands for', () => {
    expect(() => buildSanitizer({ project: 'redis', cwd: '\\\\wsl.localhost\\Distro\\home\\someone\\redis', wsl: identity })).toThrow(/POSIX folder/);
  });

  it('refuses what says the recording was made in a distro on Windows', () => {
    expect(() => sanitizer.assertClean('PATH=/usr/bin:/mnt/c/Windows/system32', 'stream')).toThrow(/Windows drive mounted/);
    expect(() => sanitizer.assertClean('Linux 5.15.167.4-microsoft-standard-WSL2', 'stream')).toThrow(/Windows Subsystem for Linux/);
    expect(() => sanitizer.assertClean('running under WSL', 'stream')).toThrow(/Windows Subsystem for Linux/);
  });

  it('refuses an email address with the pattern the fixture scan uses, and keeps the host address', () => {
    expect(() => sanitizer.assertClean('Author: Some One <someone@mail.example.org>', 'changes')).toThrow(/an email address/);
    expect(() => sanitizer.assertClean('ssh dev@build-box', 'stream')).not.toThrow();
    expect(() => sanitizer.assertClean('Author: Dev <dev@example.com>', 'changes')).not.toThrow();
  });
});

describe('notices about the recording machine\'s install', () => {
  const sanitizer = buildSanitizer({ project: 'contoso-web', cwd: process.cwd() });

  it('refuses each one, also when a repaint split its words with cursor moves', () => {
    expect(() => sanitizer.assertClean('  Fable 5.2 is here for your longest tasks. Switch with /model.', 'stream')).toThrow(/model launch announcement/);
    expect(() => sanitizer.assertClean('▎ Your plan includes API credits. Claim them at https://clau.de/api-credits', 'stream')).toThrow(/offer on the recording account's plan/);
    expect(() => sanitizer.assertClean('✻install\x1b[1Cgh\x1b[1Cfor PR status', 'stream')).toThrow(/install the GitHub CLI/);
    expect(() => sanitizer.assertClean('Updated: 26 features, 422 fixes', 'stream')).toThrow(/update notice/);
    expect(() => sanitizer.assertClean('Update installed · Restart to update', 'stream')).toThrow(/update notice/);
    expect(() => sanitizer.assertClean('✉ You\'ve\x1b[1Cgot\x1b[1Cmail', 'stream')).toThrow(/letter or a referral offer/);
    expect(() => sanitizer.assertClean('Share Claude Code and earn extra usage', 'stream')).toThrow(/letter or a referral offer/);
  });

  it('leaves an ordinary session alone', () => {
    expect(() => sanitizer.assertClean('● Bash(gh pr view 42)\n  ⎿  Update the README', 'stream')).not.toThrow();
  });
});

describe('a capture under one of the recording machine\'s agent accounts', () => {
  const account = 'D:\\state\\kangentic\\accounts\\claude\\4';
  const sanitizer = buildSanitizer({ project: 'contoso-web', cwd: process.cwd(), claudeConfigDir: account });

  it('prints the account\'s files where the sample install keeps them', () => {
    expect(sanitizer.apply(`Planning: ${account}\\plans\\a-plan.md`)).toBe('Planning: C:\\Users\\dev\\.claude\\plans\\a-plan.md');
    expect(sanitizer.apply('file:///D:/state/kangentic/accounts/claude/4/plans/a-plan.md')).toBe('file:///C:/Users/dev/.claude/plans/a-plan.md');
    expect(sanitizer.apply(JSON.stringify(`${account}\\plans`))).toBe(JSON.stringify('C:\\Users\\dev\\.claude\\plans'));
  });

  it('refuses an account folder that survived', () => {
    expect(() => sanitizer.assertClean('C:\\Users\\dev\\AppData\\Roaming\\kangentic\\accounts\\claude\\2\\plans', 'frame')).toThrow(/agent account folders/);
  });

  function sanitizerFor(claudeConfigDir?: string) {
    return buildSanitizer({ project: 'contoso-web', cwd: process.cwd(), claudeConfigDir });
  }

  it('rewrites the same folder however the option spells it', () => {
    const forwardAccount = 'D:/state/kangentic/accounts/claude/4';
    for (const spelling of [`${account}\\`, `${forwardAccount}/`, forwardAccount]) {
      expect(sanitizerFor(spelling).apply(`${account}\\plans\\a-plan.md`), spelling).toBe('C:\\Users\\dev\\.claude\\plans\\a-plan.md');
      expect(sanitizerFor(spelling).apply(`${forwardAccount}/plans/a-plan.md`), spelling).toBe('C:/Users/dev/.claude/plans/a-plan.md');
    }
  });

  // The home directory differs on each OS, so these build the folder from it and hold the output.
  it('rewrites an account folder under the home directory, absolute and from "~"', () => {
    const relative = 'state/kangentic/accounts/claude/4';
    const forwardAccount = `${os.homedir().replace(/\\/g, '/')}/${relative}`;
    const backAccount = forwardAccount.replace(/\//g, '\\');
    const relativeBack = relative.replace(/\//g, '\\');
    const underHome = sanitizerFor(backAccount);

    expect(underHome.apply(`${backAccount}\\plans\\a.md`)).toBe('C:\\Users\\dev\\.claude\\plans\\a.md');
    expect(underHome.apply(`${forwardAccount}/plans/a.md`)).toBe('C:/Users/dev/.claude/plans/a.md');
    expect(underHome.apply(JSON.stringify(`${backAccount}\\plans`))).toBe(JSON.stringify('C:\\Users\\dev\\.claude\\plans'));
    expect(underHome.apply(`~\\${relativeBack}\\plans\\a.md`)).toBe('~\\.claude\\plans\\a.md');
    expect(underHome.apply(JSON.stringify(`~\\${relativeBack}\\plans`))).toBe(JSON.stringify('~\\.claude\\plans'));
    expect(underHome.apply(`~/${relative}/plans/a.md`)).toBe('~/.claude/plans/a.md');
  });

  it('takes the folder from CLAUDE_CONFIG_DIR when the option names none', () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', 'E:\\env-state\\claude-account');
    try {
      expect(sanitizerFor().apply('E:\\env-state\\claude-account\\plans\\a.md')).toBe('C:\\Users\\dev\\.claude\\plans\\a.md');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('stripAccountLinks', () => {
  // Claude's footer as a recording carries it: "/rc" linked to the account's own session.
  const linked = (terminator: string): string => `\x1b]8;id=u-abc%123;https://claude.ai/code/session_01AbCdEf?from=cli${terminator}/rc\x1b]8;;${terminator}`;

  it('drops the session link\'s target and keeps the text in the same cells', () => {
    expect(stripAccountLinks(linked('\x1b\\'))).toBe('\x1b]8;;\x1b\\/rc\x1b]8;;\x1b\\');
    expect(stripAccountLinks(linked('\x07'))).toBe('\x1b]8;;\x07/rc\x1b]8;;\x07');
  });

  it('leaves every other link alone', () => {
    const docs = '\x1b]8;;https://docs.example.com/page\x1b\\docs\x1b]8;;\x1b\\';
    expect(stripAccountLinks(docs)).toBe(docs);
  });

  it('runs inside the capture\'s rewrite, and the leak check refuses a link that survived it', () => {
    const sanitizer = buildSanitizer({ project: 'contoso-web', cwd: process.cwd() });
    expect(sanitizer.apply(linked('\x1b\\'))).not.toContain('claude.ai/code/session_');
    expect(() => sanitizer.assertClean(linked('\x1b\\'), 'footer')).toThrow(/claude\.ai session/);
  });
});

const rewriter = { apply: (text: string) => text.replaceAll('MARKER', 'dev') };

describe('sanitizeDeep', () => {
  it('rewrites every string at any depth, keys included, and leaves other values alone', () => {
    const input = {
      kind: 'assistant',
      ts: 1234,
      done: true,
      nothing: null,
      blocks: [
        { type: 'text', text: 'read C:\\Users\\MARKER\\work\\contoso-web' },
        { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: 'C:/Users/MARKER/work/x.ts', 'MARKER-key': ['MARKER', 7] } },
      ],
    };

    const output = sanitizeDeep(input, rewriter) as typeof input & { blocks: Array<{ input?: Record<string, unknown> }> };

    expect(output).toEqual({
      kind: 'assistant',
      ts: 1234,
      done: true,
      nothing: null,
      blocks: [
        { type: 'text', text: 'read C:\\Users\\dev\\work\\contoso-web' },
        { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: 'C:/Users/dev/work/x.ts', 'dev-key': ['dev', 7] } },
      ],
    });
  });

  it('returns a copy rather than rewriting the input in place', () => {
    const input = { text: 'MARKER', nested: { text: 'MARKER' } };

    const output = sanitizeDeep(input, rewriter) as typeof input;

    expect(input.text).toBe('MARKER');
    expect(input.nested.text).toBe('MARKER');
    expect(output).not.toBe(input);
    expect(output.nested).not.toBe(input.nested);
  });

  it('passes a bare string, array, or primitive through the same rewrite', () => {
    expect(sanitizeDeep('MARKER', rewriter)).toBe('dev');
    expect(sanitizeDeep(['MARKER', 1], rewriter)).toEqual(['dev', 1]);
    expect(sanitizeDeep(42, rewriter)).toBe(42);
    expect(sanitizeDeep(undefined, rewriter)).toBeUndefined();
  });
});

describe('a WSL capture\'s share paths', () => {
  // The clone as Windows reaches it, built as a string only. Windows UNC paths are never touched
  // through node's path module here, so this holds on the Linux runner too.
  const shareHome = '\\\\wsl.localhost\\Distro\\home\\someone';
  const identity: DistroIdentity = {
    user: 'someone',
    host: 'DISTRO-PC',
    home: '/home/someone',
    homeUnc: shareHome,
    linuxCwd: '/home/someone/scratch/redis',
  };
  const shareCwd = `${shareHome}\\scratch\\redis`;
  const sanitizer = buildSanitizer({ project: 'redis', cwd: shareCwd, wsl: identity, demoPath: '/home/dev/redis' });

  it('maps the clone, in its backslash form, to the host folder', () => {
    expect(sanitizer.apply(`cwd=${shareCwd}\\src`)).toContain('cwd=/home/dev/redis');
    expect(sanitizer.apply(`cwd=${shareCwd}\\src`)).not.toContain('wsl.localhost');
  });

  // The share forms are replaced before the distro's own path, which the forward-slash share form
  // holds inside it. In the other order the share's prefix was left ahead of the host folder.
  it('maps the clone, in its forward-slash form, to the host folder', () => {
    expect(sanitizer.apply('open //wsl.localhost/Distro/home/someone/scratch/redis/src/t.c')).toBe('open /home/dev/redis/src/t.c');
  });

  it('maps the distro home, in both slash forms, to the host home', () => {
    expect(sanitizer.apply(`ls ${shareHome}`)).toBe('ls /home/dev');
    expect(sanitizer.apply('ls //wsl.localhost/Distro/home/someone')).toBe('ls /home/dev');
  });

  it('maps the home-relative form of the clone to the host folder\'s', () => {
    expect(sanitizer.apply('someone@DISTRO-PC:~/scratch/redis$ ls')).toBe('dev@build-box:~/redis$ ls');
  });

  it('refuses text that still holds a share', () => {
    expect(() => sanitizer.assertClean('\\\\wsl.localhost\\Distro\\tmp\\x', 'frame')).toThrow(/Windows Subsystem for Linux/);
    expect(() => sanitizer.assertClean(sanitizer.apply(`cwd=${shareCwd}`), 'frame')).not.toThrow();
  });
});

describe('a distro that already carries the host\'s names', () => {
  const identity: DistroIdentity = {
    user: HOST_IDENTITY.user,
    host: HOST_IDENTITY.host,
    home: HOST_IDENTITY.home,
    homeUnc: '\\\\wsl.localhost\\Distro\\home\\dev',
    linuxCwd: '/home/dev/scratch/redis',
  };
  const sanitizer = buildSanitizer({ project: 'redis', cwd: '\\\\wsl.localhost\\Distro\\home\\dev\\scratch\\redis', wsl: identity, demoPath: '/home/dev/redis' });

  it('does not refuse every capture for carrying the names the sanitizer writes', () => {
    const text = sanitizer.apply('dev@build-box:/home/dev/scratch/redis$ ls\r\n/home/dev/redis\r\ndev@build-box:~/redis$ ');
    expect(text).toContain('/home/dev/redis');
    expect(text).toContain('dev@build-box:~/redis$');
    expect(() => sanitizer.assertClean(text, 'frame')).not.toThrow();
  });
});

describe('HOST_IDENTITY', () => {
  it('matches the host and the project folder the dataset lists', () => {
    const remoteProjects = DEMO_SCENE_PROJECTS.filter((project) => project.remote !== undefined);
    // Vacuity guard: without a remote project there is nothing to compare.
    expect(remoteProjects.length).toBeGreaterThan(0);
    for (const project of remoteProjects) {
      const remote = project.remote as { hostId: string; path: string };
      const host = DEMO_SSH_HOSTS.find((candidate) => candidate.id === remote.hostId);
      expect(host, `${project.id} lives on ${remote.hostId}, which no dataset host is`).toBeDefined();
      expect(host?.destination).toBe(`${HOST_IDENTITY.user}@${HOST_IDENTITY.host}`);
      expect(remote.path.startsWith(`${HOST_IDENTITY.home}/`), `${project.id} lives at ${remote.path}`).toBe(true);
    }
  });
});
