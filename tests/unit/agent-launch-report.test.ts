/**
 * The launch failure report. Most of these failures throw nothing, so this is
 * the only signal they have. What a person loses without these tests is the one
 * event that says why a terminal never started, and the promise that the event
 * carries no prompt, output or path. `session-manager-agent-absence.test.ts` pins
 * which endings reach it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const reportHandledError = vi.hoisted(() => vi.fn());
const shuttingDown = vi.hoisted(() => ({ value: false }));
const existsSync = vi.hoisted(() => vi.fn(() => true));
// The session-id report's `node` lookup, which would otherwise read this machine's PATH.
const nodeLookup = vi.hoisted(() => vi.fn(async (): Promise<string | null> => 'C:\\Users\\dev\\node\\node.exe'));
vi.mock('which', () => ({ default: Object.assign(nodeLookup, { sync: () => null }) }));
// The network check at spawn, which would otherwise ask this machine's resolver.
const networkStateNow = vi.hoisted(() => vi.fn(async (): Promise<string> => 'online'));
const networkStateIfKnown = vi.hoisted(() => vi.fn((): string | null => null));
vi.mock('../../src/main/pty/launch-network-state', () => ({ networkStateNow, networkStateIfKnown }));

vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledError }));
vi.mock('../../src/main/analytics/analytics', () => ({ trackEvent: vi.fn() }));
vi.mock('../../src/main/shutdown-state', () => ({ isShuttingDown: () => shuttingDown.value }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, default: { ...actual, existsSync } };
});

import {
  classifiedOutputOf,
  classifyLaunchOutput,
  isIdentifiedFailureClass,
  isLaunchRetryPointless,
  hasAgentRunEvidence,
  hasAgentOwnRunEvidence,
  launchNeverStarted,
  launchTagsOf,
  lineTooLongSentence,
  logLaunchStep,
  preflightTagsOf,
  noteSessionIdCaptureWindowOpened,
  noteSessionIdCaptureWindowPassed,
  noteTypedLineRan,
  placeTagOf,
  reportLaunchFailure,
  reportLaunchRecovered,
  reportPreflightFailure,
  reportPtyPortFailure,
  reportSessionIdCaptureOutcome,
  reportSessionLaunchFailure,
  reportStalledStart,
  resetLaunchReports,
  stoppedBeforeShellsUsualLine,
} from '../../src/main/pty/agent-launch-report';
import { trackEvent } from '../../src/main/analytics/analytics';
import { isReported } from '../../src/main/analytics/handled-report';
import { AGENT_START_CEILING_MS } from '../../src/main/pty/lifecycle/agent-output-tracker';
import { AgentUserSetupError } from '../../src/shared/error-reporting/user-configuration-error';
import { cliVersionTag } from '../../src/main/agent/shared/cli-version-tag';
import { AgentCliNotFoundError } from '../../src/main/agent/shared/agent-cli-not-found';
import { wrapWorktreeSetupError } from '../../src/main/ipc/helpers/worktree-setup-error';
import { WorktreeSetupScriptError } from '../../src/main/git/worktree-errors';
import { AgentBatchShimUnresolvedError } from '../../src/main/pty/spawn/agent-start-refused';
import { recordDetectedCliIdentity, resetDetectedCliIdentities } from '../../src/main/agent/shared/cli-identity';
import realFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import conptyCaptures from '../fixtures/conpty-cmd-failures.json';
import conptyWin10Captures from '../fixtures/conpty-win10-handoff.json';
import launchCaptures from '../fixtures/launch-output-captures.json';
import { ClaudeAdapter } from '../../src/main/agent/adapters/claude/claude-adapter';
import { OpenCodeAdapter } from '../../src/main/agent/adapters/opencode';
import { CodexAdapter } from '../../src/main/agent/adapters/codex/codex-adapter';
import { AntigravityAdapter } from '../../src/main/agent/adapters/antigravity/antigravity-adapter';
import { launchOutputDetailTags, missingProgramOf, otherFromOf, shellAtBarePrompt, shellLineStateOf, unrecognizedTermOf } from '../../src/main/pty/launch-output-class';
import { buildSpawnClearPrelude } from '../../src/main/shared/paths';
import { FINAL_OUTPUT_TAIL_CHARACTERS } from '../../src/main/agent/shared/user-setup-failure';
import { npmDirectCmdShim } from '../fixtures/npm-shim-fixtures';
import { batchShimGiveUpDetailOf } from '../../src/main/agent/shared/npm-shim-target';
import { isSyntheticSessionEvent, type ManagedSession } from '../../src/main/pty/session-registry';
import { EventType, IdleReason, PromptReason, type SessionEvent } from '../../src/shared/types';
import { HostRequestUnansweredError, noteHostRequestWait } from '../../src/main/remote/link/host-request-unanswered-error';
import { fromPtyHostError, toPtyHostError } from '../../src/main/pty/host/protocol';
import { HOST_STDERR_SETTLE_MS, PtyHostExitedError, PtyHostTimeoutError, noteTimeoutFacts } from '../../src/main/pty/host/pty-host-request-errors';
import { SESSION_ID_CAPTURE_SOURCES } from '../../src/main/pty/lifecycle/session-id-manager';
import { setHostSchedulingGapSource, type HostSchedulingGap } from '../../src/main/pty/host/host-scheduling-gap';
import type { AgentParser, SessionIdHookLoadEvidence, SessionIdLoginEvidence, SessionIdStoreEvidence, StoredCliTarget } from '../../src/shared/types';

const STARTED_AT = '2026-11-04T12:00:00.000Z';
const STARTED_AT_MS = Date.parse(STARTED_AT);
const NOW = STARTED_AT_MS + 36_000;

function session(overrides: Partial<ManagedSession> = {}): ManagedSession {
  return {
    id: 'session-1-long-id',
    taskId: 'task-1',
    projectId: 'project-1',
    pty: null,
    status: 'running',
    shell: '/bin/zsh',
    cwd: '/mock/project',
    commandCwd: '/mock/project',
    startedAt: STARTED_AT,
    exitCode: null,
    resuming: true,
    transient: false,
    exitSequence: ['\x03'],
    reportsAgentStart: true,
    typedLineBytes: 1024,
    launcherUsed: false,
    agentName: 'claude',
    agentCliVersion: '2.1.302 (Claude Code)',
    startPath: 'board',
    ...overrides,
  };
}

beforeEach(() => {
  reportHandledError.mockClear();
  existsSync.mockReturnValue(true);
  nodeLookup.mockReset();
  nodeLookup.mockResolvedValue('C:\\Users\\dev\\node\\node.exe');
  networkStateNow.mockReset();
  networkStateNow.mockResolvedValue('online');
  networkStateIfKnown.mockReset();
  networkStateIfKnown.mockReturnValue(null);
  shuttingDown.value = false;
  resetLaunchReports();
  resetDetectedCliIdentities();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('launchNeverStarted', () => {
  it('holds for an agent that reports its start and showed none', () => {
    expect(launchNeverStarted(session())).toBe(true);
  });

  it.each([
    { label: 'a SessionStart', overrides: { agentStartObservedAt: NOW } },
    { label: 'an alt-screen entry', overrides: { altScreenEnteredAt: NOW } },
    { label: 'a SessionEnd', overrides: { agentEndSignaledAt: NOW } },
    { label: 'any other hook', overrides: { agentHookObservedAt: NOW } },
    { label: 'a session id the agent gave', overrides: { agentIdReportedAt: NOW } },
  ])('does not hold after $label', ({ overrides }) => {
    expect(launchNeverStarted(session(overrides))).toBe(false);
    expect(hasAgentRunEvidence(session(overrides))).toBe(true);
  });

  it('leaves out an adapter that reports neither signal, whose silence proves nothing', () => {
    expect(launchNeverStarted(session({ reportsAgentStart: false }))).toBe(false);
    expect(launchNeverStarted(session({ reportsAgentStart: undefined }))).toBe(false);
  });

  it('counts a line the agent\'s hooks wrote, or an event of its own, as evidence alone', () => {
    expect(hasAgentRunEvidence(session({ agentHookLineAt: NOW }))).toBe(true);
    expect(hasAgentRunEvidence(session({ agentOwnEventAt: NOW }))).toBe(true);
    expect(hasAgentOwnRunEvidence(session({ agentHookLineAt: NOW }))).toBe(true);
    expect(launchNeverStarted(session({ agentHookLineAt: NOW }))).toBe(false);
  });

  it('counts an event of its own as the agent\'s own evidence, and the stand-in as none', () => {
    expect(hasAgentOwnRunEvidence(session({ agentOwnEventAt: NOW }))).toBe(true);
    const standInOnly = session({ agentHookObservedAt: NOW, agentRanAt: NOW, agentRanBy: 'synthetic_event' });
    expect(hasAgentOwnRunEvidence(standInOnly)).toBe(false);
    expect(hasAgentRunEvidence(standInOnly)).toBe(true);
    expect(launchNeverStarted(standInOnly)).toBe(false);
  });

  it('takes no evidence from the shell having run the typed line', () => {
    // A shell's "command not found" lands as agentOutput too.
    expect(hasAgentRunEvidence(session({ agentOutputAt: NOW, firstOutputAt: NOW }))).toBe(false);
  });
});

// Sentry DESKTOP-2J: a stop is judged against the slowest typed line this shell ran in the run.
describe('stoppedBeforeShellsUsualLine', () => {
  const stoppedAt = STARTED_AT_MS + 17_000;
  const ranLineAt = (ranAtMs: number, overrides: Partial<ManagedSession> = {}): void => {
    noteTypedLineRan(session({ agentOutputAt: STARTED_AT_MS + ranAtMs, ...overrides }));
  };

  it('keeps the slowest time, so a fast launch later does not lower it', () => {
    ranLineAt(19_000);
    ranLineAt(2_000);
    expect(stoppedBeforeShellsUsualLine(session(), stoppedAt)).toBe(true);
  });

  it('keeps a host shell apart from a local one with the same name', () => {
    ranLineAt(19_000, { hostId: 'host-1' });
    expect(stoppedBeforeShellsUsualLine(session(), stoppedAt)).toBe(false);
    expect(stoppedBeforeShellsUsualLine(session({ hostId: 'host-1' }), stoppedAt)).toBe(true);
  });

  it('never holds for a launch whose line already ran', () => {
    ranLineAt(19_000);
    expect(stoppedBeforeShellsUsualLine(session({ agentOutputAt: STARTED_AT_MS + 1_000 }), stoppedAt)).toBe(false);
  });

  it('keeps a line that ran just under the start ceiling as the shell\'s slowest', () => {
    ranLineAt(AGENT_START_CEILING_MS - 1);
    expect(stoppedBeforeShellsUsualLine(session(), stoppedAt)).toBe(true);
  });

  it('does not keep a line that ran at the start ceiling, so a later stop still reports', () => {
    ranLineAt(AGENT_START_CEILING_MS);
    expect(stoppedBeforeShellsUsualLine(session(), stoppedAt)).toBe(false);
  });

  it('does not keep a line that ran well past the start ceiling', () => {
    ranLineAt(AGENT_START_CEILING_MS + 60_000);
    expect(stoppedBeforeShellsUsualLine(session(), stoppedAt)).toBe(false);
  });

  it('forgets every shell on reset', () => {
    ranLineAt(19_000);
    resetLaunchReports();
    expect(stoppedBeforeShellsUsualLine(session(), stoppedAt)).toBe(false);
  });
});

describe('cliVersionTag', () => {
  it.each([
    ['2.1.302', '2.1.302'],
    ['2.1.302 (Claude Code)', '2.1.302'],
    ['2026.04.29-c83a488', '2026.04.29-c83a488'],
    ['v0.2026.04.08.08.36.stable_02', 'v0.2026.04.08.08.36.stable_02'],
    ['  1.2.3\n', '1.2.3'],
  ])('keeps %j as %j', (raw, tag) => {
    expect(cliVersionTag(raw)).toBe(tag);
  });

  it.each([
    [null], [undefined], [''],
    ['/Users/dev/.local/bin/claude'],
    ['C:\\Users\\dev\\bin\\claude.exe'],
    ['Error: cannot read config at /Users/dev'],
    ['a-very-private-branch-name'],
  ])('reads %j as unknown', (raw) => {
    expect(cliVersionTag(raw)).toBe('unknown');
  });
});

describe('placeTagOf', () => {
  const sshTarget = { kind: 'ssh', hostId: 'host-1', home: '/home/dev', shellName: 'bash', localHome: '' } as StoredCliTarget;
  const wslTarget = { kind: 'wsl', distro: 'Ubuntu' } as StoredCliTarget;

  it.each<[string, Partial<ManagedSession>, string]>([
    ['a host id alone', { hostId: 'host-1' }, 'ssh'],
    ['an ssh CLI target with no host id', { hostId: null, cliTarget: sshTarget }, 'ssh'],
    ['a wsl CLI target under a native shell', { cliTarget: wslTarget, shell: 'pwsh' }, 'wsl'],
    ['a wsl shell spec with no CLI target', { shell: 'wsl -d Ubuntu' }, 'wsl'],
    ['none of them', { shell: '/bin/zsh' }, 'local'],
  ])('reads %s as %s', (_label, overrides, place) => {
    expect(placeTagOf(session(overrides))).toBe(place);
  });

  it('puts the place on an ssh session\'s launch tags', () => {
    expect(launchTagsOf(session({ hostId: 'host-1' }), NOW)).toMatchObject({ place: 'ssh' });
  });
});

describe('launchTagsOf', () => {
  it('names the agent, its version, the start path and the shell', () => {
    expect(launchTagsOf(session(), NOW)).toMatchObject({
      agent: 'claude',
      agent_cli_version: '2.1.302',
      start_path: 'board',
      shell: 'zsh',
      attempt: '1',
    });
  });

  it('counts a retry as the second attempt', () => {
    expect(launchTagsOf(session({ startPath: 'retry' }), NOW).attempt).toBe('2');
  });

  // Sentry DESKTOP-76 and 3Q on 0.72.0: nothing said whether the command was a program or a batch file.
  it.each([
    ['C:\\Users\\dev\\.local\\bin\\claude.EXE', 'exe'],
    ['C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd', 'batch'],
    ['C:\\tools\\claude.bat', 'batch'],
    ['C:\\tools\\claude.ps1', 'ps1'],
    ['/home/dev/.local/bin/claude', 'other'],
    ['claude.cmd', 'unknown'],
    [undefined, 'unknown'],
  ])('says what kind of file the command %s is as %s', (agentCliPath, kind) => {
    expect(launchTagsOf(session({ agentCliPath }), NOW).command_head_kind).toBe(kind);
  });

  // Sentry DESKTOP-76: a Claude whose Git Bash hooks found no node never showed it
  // started, and only the late-id report said whether node was on PATH.
  describe('node_on_path, for an agent whose hooks start a bare node', () => {
    it.each(['yes', 'login_shell', 'no'] as const)('sends the spawn\'s answer %s', (state) => {
      expect(launchTagsOf(session({ hooksRunNode: true, nodeOnPathAtSpawn: state }), NOW).node_on_path).toBe(state);
    });

    it('reads unknown with no stamp, and for hooks that run in a WSL distro or on a host', () => {
      expect(launchTagsOf(session({ hooksRunNode: true }), NOW).node_on_path).toBe('unknown');
      expect(launchTagsOf(session({ hooksRunNode: true, nodeOnPathAtSpawn: 'yes', shell: 'wsl.exe -d Ubuntu' }), NOW).node_on_path).toBe('unknown');
      expect(launchTagsOf(session({ hooksRunNode: true, nodeOnPathAtSpawn: 'yes', hostId: 'host-1' }), NOW).node_on_path).toBe('unknown');
    });

    it('reads unknown, never the value, for a stamp that is none of the four words', () => {
      const bogus = 'C:\\Users\\dev\\bogus' as unknown as 'yes';
      expect(launchTagsOf(session({ hooksRunNode: true, nodeOnPathAtSpawn: bogus }), NOW).node_on_path).toBe('unknown');
    });

    it('still carries the tag, as unknown, for a stamp of unknown', () => {
      const tags = launchTagsOf(session({ hooksRunNode: true, nodeOnPathAtSpawn: 'unknown' }), NOW);
      expect(tags).toHaveProperty('node_on_path', 'unknown');
    });

    it('sends nothing for an agent whose hooks need no node', () => {
      expect(launchTagsOf(session({ nodeOnPathAtSpawn: 'no' }), NOW)).not.toHaveProperty('node_on_path');
    });
  });

  // Sentry DESKTOP-4C on 0.72.0: a Codex 0.175.0 start stopped at "Hooks need review", and no
  // tag said whether the spawn had passed hooks Codex confirmed, so the screen could have been ours.
  describe('hook_trust, for an agent that confirms its hooks before passing them', () => {
    it.each(['confirmed', 'not_confirmed', 'read_failed', 'unread', 'stale', 'setup_failed', 'no_hooks'] as const)('sends the spawn\'s answer %s', (state) => {
      expect(launchTagsOf(session({ hookTrust: state }), NOW).hook_trust).toBe(state);
    });

    it('reads other, never the value, for a stamp that is none of the words', () => {
      const bogus = 'C:\\Users\\dev\\bogus' as unknown as 'confirmed';
      expect(launchTagsOf(session({ hookTrust: bogus }), NOW).hook_trust).toBe('other');
    });

    it('sends nothing for an agent that does not say', () => {
      expect(launchTagsOf(session({ hookTrust: null }), NOW)).not.toHaveProperty('hook_trust');
      expect(launchTagsOf(session({}), NOW)).not.toHaveProperty('hook_trust');
    });
  });

  // Sentry DESKTOP-4C on 0.72.0: a Codex start stopped at the folder trust screen, and no tag said
  // whether Kangentic's entry for the folder had been written, skipped or had failed.
  describe('folder_trust, for an agent that records trust for the folder before the spawn', () => {
    it.each(['written', 'already_trusted', 'already_untrusted', 'untrusted_root', 'quote_in_path', 'write_failed', 'unknown'] as const)('sends the spawn\'s answer %s', (outcome) => {
      expect(launchTagsOf(session({ folderTrust: outcome }), NOW).folder_trust).toBe(outcome);
    });

    it('reads other, never the value, when a folder reaches the stamp', () => {
      const folder = '/home/dev/secret-project/.kangentic/worktrees/7' as unknown as 'written';
      const tags = launchTagsOf(session({ folderTrust: folder }), NOW);
      expect(tags.folder_trust).toBe('other');
      expect(JSON.stringify(tags)).not.toContain('secret-project');
    });

    it('sends nothing for an agent that does not say', () => {
      expect(launchTagsOf(session({ folderTrust: null }), NOW)).not.toHaveProperty('folder_trust');
      expect(launchTagsOf(session({}), NOW)).not.toHaveProperty('folder_trust');
    });
  });

  it('buckets the times, so a tag is a fixed value and not a number per event', () => {
    const tags = launchTagsOf(session({ firstOutputAt: STARTED_AT_MS + 7_000 }), NOW);
    expect(tags.first_output_s).toBe('5-15');
    expect(tags.session_age_s).toBe('30-60');
  });

  it.each([
    { overrides: {}, printed: 'none', firstOutput: 'none' },
    { overrides: { firstOutputAt: STARTED_AT_MS + 500 }, printed: 'before_launch', firstOutput: '<1' },
    { overrides: { firstOutputAt: STARTED_AT_MS + 500, agentOutputAt: STARTED_AT_MS + 900 }, printed: 'after_launch', firstOutput: '<1' },
  ])('reads shell_printed as $printed', ({ overrides, printed, firstOutput }) => {
    const tags = launchTagsOf(session(overrides), NOW);
    expect(tags.shell_printed).toBe(printed);
    expect(tags.first_output_s).toBe(firstOutput);
  });

  it('says whether the launcher file is still there, never where', () => {
    const launcherPath = '/Users/dev/secret-project/.kangentic/sessions/abc/launch.sh';
    existsSync.mockReturnValue(true);
    expect(launchTagsOf(session({ launcherPath }), NOW).launcher).toBe('present');
    existsSync.mockReturnValue(false);
    expect(launchTagsOf(session({ launcherPath }), NOW).launcher).toBe('missing');
    expect(launchTagsOf(session(), NOW).launcher).toBe('none');
  });

  it('reports the route the typed line took', () => {
    expect(launchTagsOf(session({ typedRoute: 'shim_direct' }), NOW).typed_route).toBe('shim_direct');
    expect(launchTagsOf(session({ typedRoute: 'launcher' }), NOW).typed_route).toBe('launcher');
  });

  it('says whether the command\'s head path exists, never what it is', () => {
    const agentCliPath = '/Users/dev/.local/bin/claude';
    existsSync.mockReturnValue(true);
    expect(launchTagsOf(session({ agentCliPath }), NOW).command_head).toBe('present');
    existsSync.mockReturnValue(false);
    expect(launchTagsOf(session({ agentCliPath }), NOW).command_head).toBe('missing');
    expect(JSON.stringify(launchTagsOf(session({ agentCliPath }), NOW))).not.toContain('/Users/dev');
  });

  it.each([
    { label: 'no path', overrides: {} },
    { label: 'a bare command name the shell looks up', overrides: { agentCliPath: 'claude' } },
    { label: 'a WSL shell, whose paths this process cannot read', overrides: { agentCliPath: '/home/dev/.local/bin/claude', shell: 'wsl -d Ubuntu' } },
  ])('reads the head as unknown with $label', ({ overrides }) => {
    existsSync.mockReturnValue(false);
    expect(launchTagsOf(session(overrides), NOW).command_head).toBe('unknown');
    expect(launchTagsOf(session(overrides), NOW).command_head_since_detection).toBe('unknown');
  });

  it('says whether the head still resolves to the file detection found, never what it is', () => {
    const root = realFs.mkdtempSync(path.join(os.tmpdir(), 'launch-head-'));
    try {
      const agentCliPath = path.join(root, 'claude');
      realFs.writeFileSync(agentCliPath, '#!/bin/sh\n', { mode: 0o755 });
      expect(launchTagsOf(session({ agentCliPath }), NOW).command_head_since_detection).toBe('unknown');

      recordDetectedCliIdentity(agentCliPath);
      expect(launchTagsOf(session({ agentCliPath }), NOW).command_head_since_detection).toBe('same');

      const replacement = path.join(root, 'claude.new');
      realFs.writeFileSync(replacement, '#!/bin/sh\necho newer\n', { mode: 0o755 });
      realFs.renameSync(replacement, agentCliPath);
      const tags = launchTagsOf(session({ agentCliPath }), NOW);
      expect(tags.command_head_since_detection).toBe('changed');
      expect(JSON.stringify(tags)).not.toContain(root);
    } finally {
      realFs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('marks an overlay that gave up waiting', () => {
    expect(launchTagsOf(session(), NOW).overlay_ceiling).toBe('no');
    expect(launchTagsOf(session({ readyCeilingAt: NOW }), NOW).overlay_ceiling).toBe('tripped');
  });

  it.each([
    { shell: '/Users/dev/bin/my-custom-shell', label: 'other' },
    { shell: 'wsl -d Private-Distro', label: 'other' },
    { shell: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', label: 'pwsh' },
    { shell: '/Users/dev/.nix-profile/bin/zsh', label: 'zsh' },
  ])('reports $shell as $label', ({ shell, label }) => {
    expect(launchTagsOf(session({ shell }), NOW).shell).toBe(label);
  });

  it('sends an agent name it does not recognize the shape of as other', () => {
    expect(launchTagsOf(session({ agentName: '/Users/dev/agent' }), NOW).agent).toBe('other');
  });

  // DESKTOP-2M: a resume that found no conversation after the check answered
  // `unknown`. These say which of the check's paths it took.
  it('sends what the resume check read on a resuming session', () => {
    const resumeEvidence = { turns: 'yes', agentReport: 'status', transcript: 'on_disk', cwd: 'moved' } as const;

    expect(launchTagsOf(session({ resuming: true, resumeEvidence }), NOW)).toMatchObject({
      resume_turns: 'yes',
      resume_agent_report: 'status',
      resume_transcript: 'on_disk',
      resume_cwd: 'moved',
    });
  });

  it('sends resume_account only once the chokepoint compared the accounts', () => {
    const resumeEvidence = { turns: 'yes', agentReport: 'status', transcript: 'on_disk', cwd: 'same' } as const;

    expect(launchTagsOf(session({ resumeEvidence: { ...resumeEvidence, account: 'changed' } }), NOW).resume_account).toBe('changed');
    expect(launchTagsOf(session({ resumeEvidence }), NOW)).not.toHaveProperty('resume_account');
  });

  it('sends how the resumed session ended, only once the check read it', () => {
    const resumeEvidence = { turns: 'no', agentReport: 'none', transcript: 'not_reported', cwd: 'same' } as const;

    expect(launchTagsOf(session({ resuming: true, resumeEvidence: { ...resumeEvidence, previousEnd: 'paused_user' } }), NOW).resume_previous_end).toBe('paused_user');
    expect(launchTagsOf(session({ resuming: true, resumeEvidence }), NOW)).not.toHaveProperty('resume_previous_end');
  });

  // DESKTOP-7D: a resume refused with its transcript on disk, and every tag saying it should have worked.
  it('sends where the transcript is and whether it holds a message, only once the check read them', () => {
    const resumeEvidence = { turns: 'yes', agentReport: 'none', transcript: 'on_disk', cwd: 'same' } as const;

    expect(launchTagsOf(session({ resumeEvidence: { ...resumeEvidence, transcriptFolder: 'other', transcriptMessages: 'no' } }), NOW))
      .toMatchObject({ resume_transcript: 'on_disk', resume_transcript_folder: 'other', resume_transcript_messages: 'no' });
    const tags = launchTagsOf(session({ resumeEvidence }), NOW);
    expect(tags).not.toHaveProperty('resume_transcript_folder');
    expect(tags).not.toHaveProperty('resume_transcript_messages');
    expect(tags).not.toHaveProperty('resume_gone_check');
    // Sentry DESKTOP-7D: which step of the proof refused, when the adapter says.
    expect(launchTagsOf(session({ resumeEvidence: { ...resumeEvidence, goneCheck: 'no_root' } }), NOW).resume_gone_check).toBe('no_root');
  });

  it('sends no resume tags on a fresh session, or a resume with no evidence', () => {
    const resumeEvidence = { turns: 'no', agentReport: 'none', transcript: 'not_reported', cwd: 'unknown' } as const;

    for (const tags of [
      launchTagsOf(session({ resuming: false, resumeEvidence }), NOW),
      launchTagsOf(session({ resuming: true, resumeEvidence: null }), NOW),
    ]) {
      expect(Object.keys(tags).filter((name) => name.startsWith('resume_'))).toEqual([]);
    }
  });
});

describe('classifyLaunchOutput', () => {
  it.each([
    ['zsh: command not found: claude', 'command_not_found'],
    ['bash: claude: command not found', 'command_not_found'],
    ['/bin/bash: line 1: claude: command not found', 'command_not_found'],
    ['sh: 1: claude: not found', 'command_not_found'],
    ["'claude' is not recognized as an internal or external command,", 'command_not_found'],
    ["claude : The term 'claude' is not recognized as a name of a cmdlet", 'command_not_found'],
    ['fish: Unknown command: claude', 'command_not_found'],
    ['zsh: permission denied: claude', 'permission_denied'],
    ['bash: /usr/local/bin/claude: Permission denied', 'permission_denied'],
    ['zsh: no such file or directory: /opt/claude', 'no_such_file'],
    ['bash: /opt/claude: No such file or directory', 'no_such_file'],
    ['/bin/bash: line 1: /opt/claude: No such file or directory', 'no_such_file'],
    ['The system cannot find the path specified.', 'no_such_file'],
    // A shebang names a second path, and the line holds both phrases: the
    // command exists, its interpreter does not.
    ['bash: /opt/claude: /usr/bin/node: bad interpreter: No such file or directory', 'bad_interpreter'],
    ['zsh: /opt/claude: bad interpreter: /usr/bin/node: no such file or directory', 'bad_interpreter'],
    ['/bin/bash: line 1: /opt/claude: /usr/bin/node: bad interpreter: No such file or directory', 'bad_interpreter'],
    ['bash: /opt/claude: /usr/bin/node: bad interpreter: Permission denied', 'bad_interpreter'],
    ["error: unknown option '--session-id'", 'unknown_option'],
    ["error: unexpected argument '--foo' found", 'unknown_option'],
  ])('reads %j as %s', (line, outputClass) => {
    expect(classifyLaunchOutput(`$ claude --print\r\n${line}\r\n$ `)).toBe(outputClass);
  });

  it('reads through escape sequences', () => {
    expect(classifyLaunchOutput('\x1b[1;31mzsh: command not found: claude\x1b[0m\r\n')).toBe('command_not_found');
  });

  /**
   * Each line as a real shell printed it on a real pty, with the bracketed-paste
   * switches, clears and carriage returns around it: bash 5.2, dash, zsh 5.9,
   * fish 3.7.0 and nushell 0.116.0 on Ubuntu 24.04 (typed whole and through the
   * launcher alike), PowerShell 7. Only the temp folder is renamed, and nu's box
   * rules are cut short. `typed-launch-round-trip.test.ts` pins them again in
   * each shell CI runs.
   */
  it.each([
    // Measured on a macOS runner: BSD cat leaves the path unquoted, and the long
    // temp path wraps zsh's job line, leaving just the message once zsh's redraw
    // is read out. The wrapped tail and the redrawn prompt sit around it.
    ['cat: /tmp/p/project  one/.kangentic/sessions/session-1/launch.sh: No such file or directory\r\n', 'launcher_unreadable'],
    ['runner@host ~ %\r\n%\r\nzsh: killed\r\ngl5gw3l_w0000gn/T/kng-typed-launch-v3enVY/agent dir/signal-kill\'\r\ng\r\nrunner@host ~ % cclear; \'/private/var/folders/h5/t85nd63d71x27_8\r\n', 'killed'],
    ['runner@host ~ %\r\n%\r\nzsh: segmentation fault\r\ngl5gw3l_w0000gn/T/kng-typed-launch-7WnXYp/agent dir/signal-segv\'\r\ng\r\n', 'crashed'],
    ['runner@host ~ %\r\n%\r\nzsh: bad CPU type in executable: /tmp/p/agent dir/wrong-cpu\r\ngl5gw3l_w0000gn/T/kng-typed-launch-lVCIBO/agent dir/wrong-cpu\'\r\n', 'bad_cpu_type'],
    ["\x1b[H\x1b[2J\x1b[3Jzsh: killed     '/tmp/p/agent dir/signal-kill'\r\n", 'killed'],
    ["\x1b[H\x1b[2J\x1b[3Jzsh: segmentation fault (core dumped)  '/tmp/p/agent dir/signal-segv'\r\n", 'crashed'],
    ['\x1b[H\x1b[2J\x1b[3Jzsh: exec format error: /tmp/p/agent dir/not-a-program\r\n', 'exec_format'],
    ["\rsource: Error encountered while sourcing file ''/tmp/p/project  one/.kangentic/sessions/s1/launch.fish'':\r\nsource: No such file or directory\r\n", 'launcher_unreadable'],
    ["\x1b[H\x1b[2J\x1b[3Jfish: Job 1, ''/tmp/p/agent dir/…' terminated by signal SIGKILL (Forced quit)\r\n", 'killed'],
    ["\x1b[H\x1b[2J\x1b[3Jfish: Job 1, ''/tmp/p/agent dir/…' terminated by signal SIGSEGV (Address boundary error)\r\n", 'crashed'],
    ["\x1b[H\x1b[2J\x1b[3Jexec: Failed to execute process: '/tmp/p/agent dir/not-a-program' the file could not be run by the operating system.\r\n", 'exec_format'],
    [[
      '\x1b]2;/p> source\x07Error: \x1b[31mnu::parser::sourced_file_not_found\x1b[0m\r\n\r\n',
      '  \x1b[31m×\x1b[0m File not found\r\n',
      '   ╭─[repl_entry #1:1:8]\r\n',
      " 1 │ source '/tmp/p/project  one/.kangentic/sessions/s1/launch.nu'\r\n",
      '   ·          ──────\r\n',
      '   ·          ╰── File not found: /tmp/p/project  one/.kangentic/sessions/s1/launch.nu\r\n',
      '   ╰────\r\n',
      '  help: sourced files need to be available before your script is run\r\n',
    ].join(''), 'launcher_unreadable'],
    [[
      '\x1b[1;1H\x1b[2J\x1b[3JError: \x1b[31mnu::shell::terminated_by_signal\x1b[0m\r\n',
      '  \x1b[31m×\x1b[0m External command was terminated by a signal\r\n',
      " 1 │ clear; ^'/tmp/p/agent dir/signal-kill'\r\n",
      '   ·                              ╰── terminated by SIGKILL (9)\r\n',
    ].join(''), 'killed'],
    [[
      '\x1b[1;1H\x1b[2J\x1b[3JError: \x1b[31mnu::shell::core_dumped\x1b[0m\r\n\r\n',
      '  \x1b[31m×\x1b[0m External command core dumped\r\n',
      " 1 │ clear; ^'/tmp/p/agent dir/signal-segv'\r\n",
      '   ·                                  ╰── core dumped with SIGSEGV (11)\r\n',
      '   ╰────\r\n',
    ].join(''), 'crashed'],
    ["\x1b[?2004l\rcat: '/tmp/p/project  one/.kangentic/sessions/s1/launch.sh': No such file or directory\r\n", 'launcher_unreadable'],
    ["\x1b[?2004l\rcat: '/tmp/p/project  one/.kangentic/sessions/s1/launch.sh': Permission denied\r\n", 'launcher_unreadable'],
    ['cat: /tmp/p/project/.kangentic/sessions/s1/launch.sh: No such file or directory\r\n', 'launcher_unreadable'],
    [".: The term 'C:\\Users\\dev\\kng probe dir\\launch.ps1' is not recognized as a name of a cmdlet, function, script file, or executable program.\r\n", 'launcher_unreadable'],
    ['\x1b[?2004l\rKilled\r\n\x1b[?2004hbash-5.2$ ', 'killed'],
    ['\x1b[?2004l\rSegmentation fault (core dumped)\r\n\x1b[?2004hbash-5.2$ ', 'crashed'],
    ['\x1b[?2004l\rBus error (core dumped)\r\n', 'crashed'],
    ['\x1b[?2004l\rAborted (core dumped)\r\n', 'crashed'],
    ['\x1b[?2004l\rIllegal instruction (core dumped)\r\n', 'crashed'],
    ['Segmentation fault\r\n', 'crashed'],
    ['\x1b[?2004l\rbash: /tmp/p/agent-elf: cannot execute binary file: Exec format error\r\n', 'exec_format'],
    ['dash: 1: /tmp/p/agent-elf: Exec format error\r\n', 'exec_format'],
  ])('reads the real shell output %j as %s', (output, outputClass) => {
    expect(classifyLaunchOutput(output)).toBe(outputClass);
  });

  it.each([
    // The same words, echoed on a typed line that quotes them.
    ["$ claude 'Killed'"],
    ['$ claude "Segmentation fault (core dumped)"'],
    ["bash-5.2$ claude 'cat: /p/launch.sh: No such file or directory'"],
    ["claude 'bash: /opt/x: cannot execute binary file: Exec format error'"],
    ["$ claude 'zsh: killed and fish: Job 1, done'"],
    ["claude '╰── terminated by SIGKILL (9) twice'"],
    // A `cat` failure about some other file is not the launcher's.
    ['cat: /tmp/p/notes.txt: No such file or directory'],
    ["The term 'launch.ps1' is not recognized"],
    // nushell hands a file it cannot run to /bin/sh, which reads its bytes as a
    // command: a line that names no cause, so it stays unclassified.
    ["/tmp/p/agent dir/not-a-program: 1: \x7fELF\x02\x01\x01!!: not found"],
  ])('does not take the quoted words %j for the new classes', (text) => {
    expect(classifyLaunchOutput(`${text}\r\n`)).toBe('other');
  });

  it.each([
    // The typed line holds the task's prompt, echoed by the shell.
    ["claude 'fix the permission denied error in zsh: command not found: foo'"],
    ['$ claude "why do I get: No such file or directory"'],
    ['Working on: bash: claude: Permission denied handling'],
    [''],
    ['$ '],
  ])('does not take %j for a failure', (text) => {
    expect(classifyLaunchOutput(text)).toBe('other');
  });

  it('lets the adapter speak first, since only it knows its CLI\'s words', () => {
    const adapter = { identifyUserSetupFailure: () => ({ failure: 'login_required', line: 'Not logged in' }) } as unknown as AgentParser;
    expect(classifyLaunchOutput('zsh: command not found: claude', adapter)).toBe('login_required');
  });

  it('falls through to the shell\'s shapes when the adapter names nothing', () => {
    const adapter = { identifyUserSetupFailure: () => null } as unknown as AgentParser;
    expect(classifyLaunchOutput('zsh: command not found: claude', adapter)).toBe('command_not_found');
  });

  it('prefers the newest line', () => {
    const output = 'zsh: permission denied: old\r\nzsh: command not found: claude\r\n';
    expect(classifyLaunchOutput(output)).toBe('command_not_found');
  });

  it('looks only at the last lines, so an old failure cannot speak for this launch', () => {
    const filler = Array.from({ length: 20 }, (_, index) => `line ${index}`).join('\r\n');
    expect(classifyLaunchOutput(`zsh: command not found: old\r\n${filler}`)).toBe('other');
  });
});

describe('classifyLaunchOutput on real ConPTY output under cmd', () => {
  const { claudeResumeMiss, cmdInputLineTooLong, resumedId } = conptyCaptures;
  const namesMiss = {
    namesMissingConversation: (output: string, id: string) => output.includes(`No conversation found with session ID: ${id}`),
  } as unknown as AgentParser;

  it('names a line cmd refused, under its wrapped echo', () => {
    expect(classifyLaunchOutput(cmdInputLineTooLong)).toBe('line_too_long');
  });

  it('names a line refused for a command cmd runs for another shell', () => {
    expect(classifyLaunchOutput('PS C:\\project> & agent.cmd\r\nThe command line is too long.\r\n')).toBe('line_too_long');
  });

  it('reads the refusal a spawn types, whose prompt follows it by a cursor move with no newline', () => {
    const output = '\x1b[3J\x1b[HThe command line is too long.\x1b[3;1HC:\\Users\\dev\\project>\x1b[?25h';
    expect(classifyLaunchOutput(output)).toBe('line_too_long');
  });

  it('does not read a prompt that quotes the sentence as the refusal', () => {
    expect(classifyLaunchOutput('C:\\project>claude "The input line is too long."\r\n')).toBe('other');
  });

  it('names a conversation the CLI could not find, for a launch that resumed it', () => {
    expect(classifyLaunchOutput(claudeResumeMiss, namesMiss, resumedId)).toBe('conversation_missing');
  });

  it('never calls a fresh launch a missing conversation, since it resumed nothing', () => {
    expect(classifyLaunchOutput(claudeResumeMiss, namesMiss, null)).toBe('other');
  });

  it('asks only an adapter that knows its CLI\'s words', () => {
    expect(classifyLaunchOutput(claudeResumeMiss, undefined, resumedId)).toBe('other');
  });

  it('lets the adapter speak before a later shell-shaped line', () => {
    const output = `${claudeResumeMiss}\r\nzsh: permission denied: x\r\n`;
    expect(classifyLaunchOutput(output, namesMiss, resumedId)).toBe('conversation_missing');
    // Without the adapter's word the shell's line is what the output holds.
    expect(classifyLaunchOutput(output)).toBe('permission_denied');
  });

  it.each(['powershellShimLineTooLong', 'cmdSpawnRefusal'] as const)('names %s as a line too long, and quotes the shell\'s sentence', (key) => {
    expect(classifyLaunchOutput(conptyCaptures[key])).toBe('line_too_long');
    expect(lineTooLongSentence(conptyCaptures[key])).toBe('The command line is too long.');
  });

  it('lets the user\'s own setup speak first', () => {
    const adapter = {
      ...namesMiss,
      identifyUserSetupFailure: () => ({ failure: 'login_required', line: 'x' }),
    } as unknown as AgentParser;
    expect(classifyLaunchOutput(claudeResumeMiss, adapter, resumedId)).toBe('login_required');
  });
});

describe('isLaunchRetryPointless', () => {
  it.each(['line_too_long', 'login_required', 'bad_configuration'] as const)('answers yes for %s', (outputClass) => {
    expect(isLaunchRetryPointless(outputClass)).toBe(true);
  });

  it.each(['other', 'not_read', 'unreadable', 'conversation_missing', 'command_not_found'] as const)('answers no for %s', (outputClass) => {
    expect(isLaunchRetryPointless(outputClass)).toBe(false);
  });

  // The shell classes stay retryable on purpose: a launch that died of its own
  // accord or on a transient file state can succeed on the next try.
  it.each(['exec_format', 'killed', 'crashed', 'launcher_unreadable', 'bad_cpu_type'] as const)('answers no for the shell class %s', (outputClass) => {
    expect(isLaunchRetryPointless(outputClass)).toBe(false);
  });
});

describe('reportLaunchFailure', () => {
  const tags = { agent: 'claude', attempt: '1' };

  it('sends a fixed message under the stage name, with a fingerprint per cause', () => {
    reportLaunchFailure({ stage: 'shell_exit', cause: 'command_not_found', tags });

    expect(reportHandledError).toHaveBeenCalledTimes(1);
    const [error, eventTags, contexts, fingerprint] = reportHandledError.mock.calls[0];
    expect((error as Error).name).toBe('AgentLaunchShellExitError');
    expect((error as Error).message).toBe('Agent launch failed: shell_exit (command_not_found)');
    expect(eventTags).toMatchObject({ source: 'agent_launch', stage: 'shell_exit', cause: 'command_not_found', platform: process.platform, agent: 'claude' });
    expect(contexts).toEqual({});
    expect(fingerprint).toEqual(['agent-launch', 'shell_exit', 'command_not_found']);
  });

  it('gives each cause its own issue', () => {
    reportLaunchFailure({ stage: 'never_started', cause: 'command_not_found', tags });
    reportLaunchFailure({ stage: 'never_started', cause: 'other', tags });

    const fingerprints = reportHandledError.mock.calls.map((call) => call[3]);
    expect(fingerprints[0]).not.toEqual(fingerprints[1]);
  });

  it('reports a class once per run, so one broken machine cannot use up the quota', () => {
    for (let index = 0; index < 5; index += 1) {
      reportLaunchFailure({ stage: 'never_started', cause: 'other', tags });
    }
    expect(reportHandledError).toHaveBeenCalledTimes(1);
  });

  it('keeps the local line for a report the latch held back', () => {
    reportLaunchFailure({ stage: 'never_started', cause: 'other', tags });
    reportLaunchFailure({ stage: 'never_started', cause: 'other', tags });
    expect(vi.mocked(console.warn)).toHaveBeenCalledTimes(2);
  });

  it('sends one event per agent for the same stage, cause and attempt', () => {
    reportLaunchFailure({ stage: 'never_started', cause: 'other', tags: { agent: 'claude', attempt: '1' } });
    reportLaunchFailure({ stage: 'never_started', cause: 'other', tags: { agent: 'codex', attempt: '1' } });
    expect(reportHandledError).toHaveBeenCalledTimes(2);
    expect(reportHandledError.mock.calls.map((call) => call[1].agent)).toEqual(['claude', 'codex']);
  });

  it('sends one event when the same agent fails twice, and logs both', () => {
    reportLaunchFailure({ stage: 'never_started', cause: 'other', tags: { agent: 'codex', attempt: '1' } });
    reportLaunchFailure({ stage: 'never_started', cause: 'other', tags: { agent: 'codex', attempt: '1' } });
    expect(reportHandledError).toHaveBeenCalledTimes(1);
    expect(vi.mocked(console.warn)).toHaveBeenCalledTimes(2);
  });

  it('lets a retry that failed through the latch of the attempt before it', () => {
    reportLaunchFailure({ stage: 'never_started', cause: 'other', tags: { attempt: '1' } });
    reportLaunchFailure({ stage: 'never_started', cause: 'other', tags: { attempt: '2' } });
    expect(reportHandledError).toHaveBeenCalledTimes(2);
  });

  it('sends none of the text of an error it was handed, and keeps its frames', () => {
    const error = new TypeError("cannot read /Users/dev/secret-project/launch.sh on branch 'fix-acme-billing'");
    const frames = error.stack?.slice(error.stack.search(/\n\s+at /)) ?? '';
    reportLaunchFailure({ stage: 'preflight', cause: 'agent_start', tags, error });

    const sent = reportHandledError.mock.calls[0][0] as Error;
    expect(sent.name).toBe('AgentLaunchPreflightError');
    expect(sent.message).toBe('Agent launch failed: preflight (agent_start)');
    expect(sent.stack).toBe(`AgentLaunchPreflightError: Agent launch failed: preflight (agent_start)${frames}`);
    expect(sent.stack).not.toMatch(/secret-project|acme/);
  });

  it('marks the error it was handed, so a later chokepoint skips it', () => {
    const error = new Error('spawn broke');
    reportLaunchFailure({ stage: 'preflight', cause: 'agent_start', tags, error });
    expect(isReported(error)).toBe(true);
  });

  it('hands a missing CLI to the filter as its own type, which is what excludes it', () => {
    const error = new AgentCliNotFoundError('claude', 'Claude Code');
    reportLaunchFailure({ stage: 'preflight', cause: 'agent_start', tags, error });
    // A copy would lose the type. launch-user-setup-exclusion.test.ts runs the real filter.
    expect(reportHandledError.mock.calls[0][0]).toBe(error);
    expect(vi.mocked(console.warn)).toHaveBeenCalledTimes(1);
  });
});

/** What cmd prints for a quoted program path that is not on disk, under a PowerShell that handed it a `.cmd` head. */
const CMD_PATH_NOT_FOUND = 'PS C:\\project> codex\r\nThe system cannot find the path specified.\r\nPS C:\\project> ';

/** The wrapper's quoted target, which is never on disk. */
const GONE_WRAPPER_TARGET = 'C:\\tools\\codex\\codex.exe';

/**
 * Sentry DESKTOP-4Z's shape: a `.cmd` wrapper on disk whose quoted absolute
 * target is gone, on a platform that reads as Windows. The wrapper is a real
 * file, so the shim reader runs as it does in production, and the head is
 * checked as a Windows path on any host. Registers its own hooks.
 */
function useGoneWrapperShim(): { shimPath: () => string; setPlatform: (platform: NodeJS.Platform) => void } {
  const originalPlatform = process.platform;
  let root = '';
  let shimPath = '';
  beforeEach(() => {
    root = realFs.mkdtempSync(path.join(os.tmpdir(), 'launch-shim-'));
    shimPath = path.join(root, 'codex.cmd');
    realFs.writeFileSync(shimPath, `@echo off\r\n"${GONE_WRAPPER_TARGET}" %*\r\n`);
    existsSync.mockImplementation((candidate: unknown) => candidate !== GONE_WRAPPER_TARGET);
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  });
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    existsSync.mockReturnValue(true);
    realFs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return {
    shimPath: () => shimPath,
    setPlatform: (platform) => Object.defineProperty(process, 'platform', { value: platform, configurable: true }),
  };
}

const SHIM_TAG_NAMES = [
  'batch_shim',
  'batch_shim_shape',
  'batch_shim_ps1',
  'shim_target',
  'shim_target_kind',
  'shim_program_state',
  'batch_shim_variable',
  'batch_shim_variable_name',
  'batch_shim_arguments',
  'batch_shim_starts',
  'batch_shim_lines',
] as const;

describe('reportSessionLaunchFailure', () => {
  const COMMAND = "claude --session-id abc 'ship the Acme secret migration'";
  const OUTPUT = `$ ${COMMAND}\r\nzsh: command not found: claude\r\n$ `;

  // Sentry DESKTOP-2E and 2G: a Claude resume on a machine with no working DNS read
  // never_started, and nothing said the network was down. The state is taken at the
  // spawn and read when the report is built, so the retry waits on nothing new.
  describe('the network at the spawn', () => {
    it.each(['offline', 'no_dns', 'online'])('sends network %s, as the check at the spawn found it', async (state) => {
      networkStateNow.mockResolvedValue(state);
      const target = session();
      logLaunchStep(target, 'spawned');
      await vi.waitFor(() => expect(networkStateNow).toHaveBeenCalledTimes(1));
      await Promise.resolve();
      reportSessionLaunchFailure({ session: target, stage: 'never_started', readOutput: async () => '' });
      await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ stage: 'never_started', network: state });
    });

    it('sends network unknown when the spawn check had not answered', async () => {
      networkStateNow.mockReturnValueOnce(new Promise(() => undefined));
      const target = session();
      logLaunchStep(target, 'spawned');
      reportSessionLaunchFailure({ session: target, stage: 'never_started', readOutput: async () => '' });
      await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ network: 'unknown', network_at_judge: 'online' });
    });

    it('checks the network again at the judgment, and only the send waits for it', async () => {
      networkStateNow.mockResolvedValueOnce('online');
      const target = session();
      logLaunchStep(target, 'spawned');
      await vi.waitFor(() => expect(networkStateNow).toHaveBeenCalledTimes(1));
      await Promise.resolve();
      let answerJudgeCheck: (state: string) => void = () => undefined;
      networkStateNow.mockReturnValueOnce(new Promise<string>((resolve) => { answerJudgeCheck = resolve; }));
      reportSessionLaunchFailure({ session: target, stage: 'never_started', readOutput: async () => '' });
      // The retry waits on this read, so it answers while the check is still out.
      await target.launchOutputRead;
      expect(reportHandledError).not.toHaveBeenCalled();
      answerJudgeCheck('no_dns');
      await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ network: 'online', network_at_judge: 'no_dns' });
    });

    // The documented decision: a quit that starts while the judgment check is out drops
    // the event, since nothing sent then would land. What a person loses without this is
    // a Sentry send fired into a closing app. The retry's read still answers.
    it('drops the event when a quit starts while the judgment check is out, and the read still answers', async () => {
      networkStateNow.mockResolvedValueOnce('online');
      const target = session();
      logLaunchStep(target, 'spawned');
      await vi.waitFor(() => expect(networkStateNow).toHaveBeenCalledTimes(1));
      await Promise.resolve();
      let answerJudgeCheck: (state: string) => void = () => undefined;
      networkStateNow.mockReturnValueOnce(new Promise<string>((resolve) => { answerJudgeCheck = resolve; }));
      reportSessionLaunchFailure({ session: target, stage: 'never_started', readOutput: async () => OUTPUT });
      await expect(target.launchOutputRead).resolves.toBe('command_not_found');
      expect(reportHandledError).not.toHaveBeenCalled();
      shuttingDown.value = true;
      answerJudgeCheck('no_dns');
      // Let the check's answer and the send's own continuation run before asserting a non-event.
      for (let turn = 0; turn < 10; turn++) await Promise.resolve();
      expect(reportHandledError).not.toHaveBeenCalled();
    });

    it('sends network unknown for a launch whose spawn was never stamped', async () => {
      reportSessionLaunchFailure({ session: session(), stage: 'never_started', readOutput: async () => '' });
      await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
      expect(reportHandledError.mock.calls[0][1].network).toBe('unknown');
    });

    it('sends the retry launch\'s own network on a recovered report', async () => {
      networkStateNow.mockResolvedValue('no_dns');
      const retry = session({ startPath: 'retry' });
      logLaunchStep(retry, 'spawned');
      await vi.waitFor(() => expect(networkStateNow).toHaveBeenCalledTimes(1));
      await Promise.resolve();
      networkStateIfKnown.mockReturnValue('online');
      // Sent at once, as before the tag: it takes the last answer and waits for none.
      reportLaunchRecovered(retry);
      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ cause: 'recovered', network: 'no_dns', network_at_judge: 'online' });
    });

    it.each([[null, 'unknown'], ['no_dns', 'no_dns']] as const)(
      'sends a report with no ring to read at once, with the last answer (%s reads %s)',
      (lastAnswer, expected) => {
        networkStateIfKnown.mockReturnValue(lastAnswer);
        reportSessionLaunchFailure({ session: session(), stage: 'abandoned' });
        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportHandledError.mock.calls[0][1].network_at_judge).toBe(expected);
        expect(networkStateNow).not.toHaveBeenCalled();
      },
    );

    it('checks the network at the spawn step only', () => {
      const target = session();
      for (const step of ['first_output', 'typed_line_ran', 'agent_ran', 'exited'] as const) logLaunchStep(target, step);
      expect(networkStateNow).not.toHaveBeenCalled();
    });
  });

  it('sends the class of the output and none of its text', async () => {
    const target = session({ cwd: '/Users/dev/secret-project', launcherPath: '/Users/dev/secret-project/launch.sh' });
    reportSessionLaunchFailure({ session: target, stage: 'never_started', readOutput: async () => OUTPUT });
    await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));

    const [error, eventTags] = reportHandledError.mock.calls[0];
    expect(eventTags.output_class).toBe('command_not_found');
    expect(eventTags.cause).toBe('command_not_found');
    const sent = JSON.stringify([(error as Error).message, eventTags]);
    expect(sent).not.toContain('Acme');
    expect(sent).not.toContain('claude --session-id');
    expect(sent).not.toContain('/Users/dev');
  });

  describe('a resumed conversation the CLI says does not exist', () => {
    const resumedId = conptyCaptures.resumedId;
    const namesMiss = {
      namesMissingConversation: (output: string, id: string) => output.includes(`No conversation found with session ID: ${id}`),
    } as unknown as AgentParser;

    it('is reported as conversation_missing when the launch resumed', async () => {
      const target = session({ agentParser: namesMiss, resuming: true, agentSessionId: resumedId });
      reportSessionLaunchFailure({ session: target, stage: 'never_started', readOutput: async () => conptyCaptures.claudeResumeMiss });
      await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
      expect(reportHandledError.mock.calls[0][1].output_class).toBe('conversation_missing');
    });

    it('is not reported as one when the launch was fresh, which resumed nothing', async () => {
      const target = session({ agentParser: namesMiss, resuming: false, agentSessionId: resumedId });
      reportSessionLaunchFailure({ session: target, stage: 'never_started', readOutput: async () => conptyCaptures.claudeResumeMiss });
      await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
      expect(reportHandledError.mock.calls[0][1].output_class).not.toBe('conversation_missing');
    });
  });

  describe('a launch that never started, whose .cmd head printed cmd\'s cannot-find-the-path', () => {
    const wrapper = useGoneWrapperShim();

    it('reads the head shim and names the target it quotes as gone', async () => {
      const target = session({ shell: 'pwsh', agentCliPath: wrapper.shimPath() });
      reportSessionLaunchFailure({ session: target, stage: 'never_started', readOutput: async () => CMD_PATH_NOT_FOUND });
      await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
      const tags = reportHandledError.mock.calls[0][1];
      expect(tags).toMatchObject({ output_class: 'no_such_file', batch_shim: 'target_missing', batch_shim_shape: 'absolute_path', shim_target: 'missing', shim_target_kind: 'exe' });
      expect(JSON.stringify(tags)).not.toContain('codex.exe');
    });

    it('reads no shim for a shell_exit, a stage whose no_such_file is not the chain\'s', async () => {
      const target = session({ shell: 'pwsh', agentCliPath: wrapper.shimPath() });
      reportSessionLaunchFailure({ session: target, stage: 'shell_exit', readOutput: async () => CMD_PATH_NOT_FOUND });
      await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
      for (const name of SHIM_TAG_NAMES) expect(reportHandledError.mock.calls[0][1]).not.toHaveProperty(name);
    });

    async function sentShimTags(
      overrides: Partial<ManagedSession>,
      stage: 'never_started' | 'abandoned' = 'never_started',
      printed: string = CMD_PATH_NOT_FOUND,
    ): Promise<Record<string, string>> {
      reportSessionLaunchFailure({ session: session({ shell: 'pwsh', ...overrides }), stage, readOutput: async () => printed });
      await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
      return reportHandledError.mock.calls[0][1];
    }

    it('says a wrapper whose quoted target is on disk resolves, with no target tags', async () => {
      existsSync.mockReturnValue(true);
      const tags = await sentShimTags({ agentCliPath: wrapper.shimPath() });
      expect(tags).toMatchObject({ output_class: 'no_such_file', batch_shim: 'resolves' });
      expect(tags).not.toHaveProperty('shim_target');
    });

    it('names whether a present wrapper target is on disk, and its kind, when the wrapper is still refused', async () => {
      existsSync.mockReturnValue(true);
      realFs.writeFileSync(wrapper.shimPath(), `@echo off\r\n"C:\\tools\\runner.exe" "${GONE_WRAPPER_TARGET}" %*\r\n`);
      const tags = await sentShimTags({ agentCliPath: wrapper.shimPath() });
      expect(tags).toMatchObject({
        batch_shim: 'unparsed',
        batch_shim_shape: 'absolute_path',
        shim_target: 'present',
        shim_target_kind: 'exe',
      });
    });

    // DESKTOP-3Y on 0.65.0: a refused `absolute_path` Claude wrapper said
    // nothing of its target. The detail comes from the real resolver over the
    // wrapper on disk, as `launchRefusal` builds it.
    it('sends the target\'s presence and kind on a start refused before its PTY', () => {
      const detail = batchShimGiveUpDetailOf(wrapper.shimPath());
      expect(detail).not.toBeNull();
      reportPreflightFailure({
        cause: 'agent_start',
        agent: 'codex',
        startPath: 'board',
        error: new AgentBatchShimUnresolvedError(detail ?? { gaveUp: 'unreadable' }),
      });
      const tags = reportHandledError.mock.calls[0][1];
      expect(tags).toMatchObject({
        cause: 'batch_shim_unresolved',
        batch_shim: 'target_missing',
        batch_shim_shape: 'absolute_path',
        shim_target: 'missing',
        shim_target_kind: 'exe',
        start_refused_reason: 'prompt-too-long',
      });
      expect(JSON.stringify(tags)).not.toContain('codex.exe');
    });

    it('names a .ps1 target the shim calls with no program, and sends no shim_target for it', async () => {
      realFs.writeFileSync(wrapper.shimPath(), npmDirectCmdShim('claude.ps1'));
      const tags = await sentShimTags({ agentCliPath: wrapper.shimPath() });
      expect(tags).toMatchObject({ output_class: 'no_such_file', batch_shim: 'target_ps1', batch_shim_ps1: 'no_program' });
      expect(tags).not.toHaveProperty('shim_target');
    });

    // DESKTOP-3Y on 0.66.0: the launch read a shim's `%NAME%` against the spawn's
    // own environment, so the report must too, or a shim that started fine would
    // read here as one that could not.
    it('reads a shim\'s SET against the adapter\'s variables, as its launch did', async () => {
      existsSync.mockReturnValue(true);
      realFs.writeFileSync(wrapper.shimPath(), [
        '@echo off',
        'set "ANTHROPIC_BASE_URL=%KANGENTIC_TEST_ADAPTER_ONLY_ROOT%/v1"',
        'powershell -NoProfile -File "%~dp0claude.ps1" %*',
        '',
      ].join('\r\n'));
      const tags = await sentShimTags({ agentCliPath: wrapper.shimPath(), adapterEnv: { KANGENTIC_TEST_ADAPTER_ONLY_ROOT: 'https://proxy.invalid' } });
      expect(tags).toMatchObject({ output_class: 'no_such_file', batch_shim: 'resolves' });

      resetLaunchReports();
      reportHandledError.mockClear();
      const withoutAdapter = await sentShimTags({ agentCliPath: wrapper.shimPath() });
      expect(withoutAdapter).toMatchObject({
        batch_shim: 'target_ps1',
        batch_shim_ps1: 'own_variable',
        batch_shim_variable: 'unresolved_reference',
        batch_shim_variable_name: 'other',
      });
      expect(JSON.stringify(withoutAdapter)).not.toContain('proxy.invalid');
    });

    // The shim is read inside the send, so a head gone by then must cost the
    // report its shim tags at most, never the report itself.
    it('still sends the report when the head shim cannot be read, and names it unreadable', async () => {
      realFs.rmSync(wrapper.shimPath(), { force: true });
      const tags = await sentShimTags({ agentCliPath: wrapper.shimPath() });
      expect(tags).toMatchObject({ output_class: 'no_such_file', batch_shim: 'unreadable' });
      expect(tags).not.toHaveProperty('shim_target');
    });

    it.each([
      ['a WSL shell', { shell: 'wsl.exe -d Ubuntu' }],
      ['a CLI that runs in a WSL distro', { cliTarget: { kind: 'wsl', distro: 'Ubuntu' } as StoredCliTarget }],
      ['a relative head', { agentCliPath: 'codex.cmd' }],
      ['no head at all', { agentCliPath: undefined }],
    ])('reads no shim for %s, whose head is not this disk\'s Windows shim', async (_label, overrides) => {
      const tags = await sentShimTags({ agentCliPath: wrapper.shimPath(), ...overrides });
      expect(tags.output_class).toBe('no_such_file');
      for (const name of SHIM_TAG_NAMES) expect(tags).not.toHaveProperty(name);
    });

    it('reads no shim for a session on an SSH host, whose head is not on this disk', async () => {
      const printed = 'bash: /opt/claude: No such file or directory\r\n';
      const tags = await sentShimTags({ agentCliPath: wrapper.shimPath(), hostId: 'host-1' }, 'never_started', printed);
      expect(tags.output_class).toBe('no_such_file');
      for (const name of SHIM_TAG_NAMES) expect(tags).not.toHaveProperty(name);
    });

    // Sentry DESKTOP-76 on 0.72.0: a person stops a launch that printed this, and the report said nothing of the shim.
    it('reads the head shim for an abandoned launch too', async () => {
      const tags = await sentShimTags({ agentCliPath: wrapper.shimPath() }, 'abandoned');
      expect(tags).toMatchObject({ output_class: 'no_such_file', batch_shim: 'target_missing', shim_target: 'missing' });
    });

    // A Design agent's start that stalled behind a .cmd head whose target is gone reads the shim as an abandoned launch does.
    it('reads the head shim for a stalled start too', async () => {
      const target = session({ shell: 'pwsh', agentCliPath: wrapper.shimPath() });
      reportStalledStart(target, async () => CMD_PATH_NOT_FOUND, false);
      await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ output_class: 'no_such_file', batch_shim: 'target_missing', shim_target: 'missing' });
    });
  });

  // Sentry DESKTOP-93: three stalls of one Design agent could not say whether Claude had started,
  // or where the renderer Kangentic waited for was chosen.
  describe('a stalled start\'s agent_started and renderer_from', () => {
    async function stalledTags(overrides: Partial<ManagedSession>): Promise<Record<string, string>> {
      reportStalledStart(session({ resuming: false, ...overrides }), async () => 'an input box Kangentic did not recognize\r\n', false);
      await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
      return reportHandledError.mock.calls[0][1];
    }

    it.each(['environment', 'settings', 'default'] as const)('says the agent started, and that its renderer came from %s', async (rendererFrom) => {
      expect(await stalledTags({ agentStartObservedAt: STARTED_AT_MS + 2_000, rendererFrom })).toMatchObject({ stage: 'start_stalled', agent_started: 'yes', renderer_from: rendererFrom });
    });

    it('says the agent had not started, with no renderer tag for an agent that does not say', async () => {
      const tags = await stalledTags({ agentStartObservedAt: undefined, rendererFrom: null });
      expect(tags.agent_started).toBe('no');
      expect(tags).not.toHaveProperty('renderer_from');
    });

    it('sends other for a renderer source outside the known words, and not its text', async () => {
      const tags = await stalledTags({ rendererFrom: 'C:\\Users\\dev\\settings.json' as unknown as ManagedSession['rendererFrom'] });
      expect(tags.renderer_from).toBe('other');
      expect(JSON.stringify(tags)).not.toContain('settings.json');
    });
  });

  // Sentry DESKTOP-76 and 3Q on 0.72.0: cmd could not run a term that is nowhere in the typed line, and the
  // report said only `unrecognized_term=other`. A `.cmd` head whose own program is gone prints exactly that.
  describe('a .cmd head whose shim starts a program cmd cannot find', () => {
    const wrapper = useGoneWrapperShim();
    const CAPTURED_SHIM_FOLDER = 'C:\\Users\\Public\\kcap\\npm';
    const shimFolder = (): string => path.dirname(wrapper.shimPath());
    const output = (): string => launchCaptures.cmdShimTargetMissing.replaceAll(CAPTURED_SHIM_FOLDER, () => shimFolder());
    const typedLine = (): string => launchCaptures.cmdLaunchTypedLines.cmdShimTargetMissing.replaceAll(CAPTURED_SHIM_FOLDER, () => shimFolder());
    const launch = (overrides: Partial<ManagedSession> = {}): ManagedSession => (
      session({ shell: 'cmd.exe', resuming: false, agentCliPath: wrapper.shimPath(), typedLine: typedLine(), ...overrides })
    );

    beforeEach(() => {
      realFs.writeFileSync(wrapper.shimPath(), npmDirectCmdShim('node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe'));
      existsSync.mockImplementation((candidate: unknown) => !String(candidate).endsWith('claude.exe'));
    });

    async function sentTags(stage: 'never_started' | 'abandoned', overrides: Partial<ManagedSession> = {}, printed: string = output()): Promise<Record<string, string>> {
      reportSessionLaunchFailure({ session: launch(overrides), stage, readOutput: async () => printed });
      await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
      return reportHandledError.mock.calls[0][1];
    }

    it.each(['never_started', 'abandoned'] as const)('names the shim\'s program and its missing target for %s, never the path', async (stage) => {
      const tags = await sentTags(stage);
      expect(tags).toMatchObject({
        output_class: 'command_not_found',
        unrecognized_term: 'shim_program',
        command_head_kind: 'batch',
        batch_shim: 'target_missing',
      });
      const sent = JSON.stringify(reportHandledError.mock.calls[0]);
      for (const piece of ['node_modules', 'anthropic', 'claude.exe', 'invoices', path.basename(shimFolder())]) expect(sent).not.toContain(piece);
    });

    it('still does once a person has typed, rather than read the line as their typo', async () => {
      expect(await sentTags('abandoned', { hasUserInput: true })).toMatchObject({
        output_class: 'command_not_found',
        unrecognized_term: 'shim_program',
        user_input: 'yes',
      });
    });

    it('reads the shim once for a term outside the typed line, and never for one in it', () => {
      const readFile = vi.spyOn(realFs, 'readFileSync');
      const shimReads = (): number => readFile.mock.calls.filter(([candidate]) => candidate === wrapper.shimPath()).length;
      expect(classifiedOutputOf(launch({ hasUserInput: true }), output()).readTags).toEqual({ unrecognized_term: 'shim_program' });
      expect(shimReads()).toBe(1);

      const missingHead = `'"${wrapper.shimPath()}"' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n`;
      const headLaunch = launch({ hasUserInput: true, typedLine: `cls & "${wrapper.shimPath()}" --permission-mode auto` });
      expect(classifiedOutputOf(headLaunch, missingHead).readTags).toEqual({ unrecognized_term: 'head' });
      expect(shimReads()).toBe(1);
    });

    it('reads the shim for a term it does not name, so the report still says what the shim is', async () => {
      realFs.writeFileSync(wrapper.shimPath(), npmDirectCmdShim('bin\\other.exe'));
      expect(await sentTags('never_started')).toMatchObject({ unrecognized_term: 'other', batch_shim: 'resolves' });
    });

    it('says the head is a program of its own, with no shim tags, for an .exe', async () => {
      const tags = await sentTags('never_started', { agentCliPath: path.join(shimFolder(), 'claude.exe') });
      expect(tags).toMatchObject({ unrecognized_term: 'other', command_head_kind: 'exe' });
      for (const name of SHIM_TAG_NAMES) expect(tags).not.toHaveProperty(name);
    });

    it('reads no shim for a session on an SSH host, whose head is not on this disk', async () => {
      // PowerShell runs on Linux too. It quotes the program this shim names, so a read of the shim would say `shim_program`.
      const program = path.join(shimFolder(), 'node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe');
      const printed = `&: The term '${program}' is not recognized as a name of a cmdlet, function, script file, or executable program.\r\n`;
      const tags = await sentTags('never_started', { hostId: 'host-1' }, printed);
      expect(tags).toMatchObject({ output_class: 'command_not_found', unrecognized_term: 'other' });
      for (const name of SHIM_TAG_NAMES) expect(tags).not.toHaveProperty(name);
    });
  });

  // An npm-installed Claude whose program an update has moved aside, replaced by its placeholder, or holds
  // open. cmd runs the `.cmd` shim and PowerShell its `.ps1` sibling, and each says so in its own words:
  // PowerShell 7 behind a gutter, and 5.1 wrapped by hand, in the middle of the path in a narrow terminal.
  describe('a shim whose program an update is replacing, as each shell says it', () => {
    const typedLineOf = (name: string): string => launchCaptures.shimTargetTypedLines[name.startsWith('cmd') ? 'cmd' : 'powershell'];
    const shimPrograms = (): string[] => [launchCaptures.shimTargetPath];

    it.each([
      ['cmdTargetPlaceholder', 'exec_format', {}],
      ['cmdTargetInUse', 'file_in_use', {}],
      ['powershell51TargetMissingNarrow', 'command_not_found', { unrecognized_term: 'shim_program' }],
      ['powershell51TargetMissingNarrowResized', 'command_not_found', { unrecognized_term: 'shim_program' }],
      ['powershell51TargetPlaceholder', 'exec_format', {}],
      ['powershell51TargetPlaceholderNarrow', 'exec_format', {}],
      ['powershell51TargetInUseNarrow', 'file_in_use', {}],
      ['pwsh7TargetMissing', 'command_not_found', { unrecognized_term: 'shim_program' }],
      ['pwsh7TargetMissingNarrowResized', 'command_not_found', { unrecognized_term: 'shim_program' }],
      ['pwsh7TargetPlaceholder', 'exec_format', {}],
      ['pwsh7TargetInUseNarrow', 'file_in_use', {}],
      ['pwsh7NotAProgram', 'exec_format', {}],
      ['powershell51NotAProgram', 'exec_format', {}],
      ['cmdTargetEmpty', 'permission_denied', {}],
    ] as const)('reads %s as %s', (name, outputClass, detailTags) => {
      for (const userTyped of [false, true]) {
        const typed = { typedLine: typedLineOf(name), userTyped, shimPrograms };
        expect(classifyLaunchOutput(launchCaptures[name], undefined, null, typed)).toBe(outputClass);
        expect(launchOutputDetailTags(launchCaptures[name], outputClass, undefined, typed)).toEqual(detailTags);
      }
    });

    it.each(['exec_format', 'file_in_use'] as const)('keeps the retry for %s, since the update ends', (outputClass) => {
      expect(isLaunchRetryPointless(outputClass)).toBe(false);
    });


    // The report is sent once the launch was judged, so what is at the program's path by then says which
    // update it was: one that has ended, one still running, or one cut short, which nothing finishes.
    describe('what is at the program\'s path when the report is sent', () => {
      const wrapper = useGoneWrapperShim();
      const binFolder = (): string => path.join(path.dirname(wrapper.shimPath()), 'node_modules', '@anthropic-ai', 'claude-code', 'bin');
      const cmdHead = (): string => path.join(path.dirname(wrapper.shimPath()), 'claude.cmd');
      const ps1Head = (): string => path.join(path.dirname(wrapper.shimPath()), 'claude.ps1');

      beforeEach(() => {
        existsSync.mockImplementation((candidate: unknown) => realFs.lstatSync(String(candidate), { throwIfNoEntry: false }) !== undefined);
        realFs.mkdirSync(binFolder(), { recursive: true });
        realFs.writeFileSync(cmdHead(), npmDirectCmdShim('node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe'));
        // npm 11's `.ps1` shim for a package whose bin is a program.
        realFs.writeFileSync(ps1Head(), [
          '#!/usr/bin/env pwsh',
          '$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent',
          '',
          'if ($MyInvocation.ExpectingInput) {',
          '  $input | & "$basedir/node_modules/@anthropic-ai/claude-code/bin/claude.exe"   $args',
          '} else {',
          '  & "$basedir/node_modules/@anthropic-ai/claude-code/bin/claude.exe"   $args',
          '}',
          'exit $LASTEXITCODE',
          '',
        ].join('\n'));
      });

      async function sentTags(capture: 'cmdTargetPlaceholder' | 'cmdTargetInUse' | 'cmdTargetEmpty' | 'pwsh7TargetMissing' | 'powershell51TargetMissingNarrow'): Promise<Record<string, string>> {
        const cmd = capture.startsWith('cmd');
        const launch = session({ shell: cmd ? 'cmd.exe' : 'pwsh.exe', resuming: false, agentCliPath: cmd ? cmdHead() : ps1Head(), typedLine: typedLineOf(capture) });
        reportSessionLaunchFailure({ session: launch, stage: 'never_started', readOutput: async () => launchCaptures[capture] });
        await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
        const sent = JSON.stringify(reportHandledError.mock.calls[0]);
        for (const piece of ['node_modules', 'anthropic', 'claude.exe', 'invoices', 'kcap']) expect(sent).not.toContain(piece);
        return reportHandledError.mock.calls[0][1];
      }

      it('is whole once the update has ended', async () => {
        realFs.writeFileSync(path.join(binFolder(), 'claude.exe'), 'MZ whole');
        expect(await sentTags('cmdTargetPlaceholder')).toMatchObject({ output_class: 'exec_format', batch_shim: 'resolves', shim_program_state: 'whole' });
      });

      it('is not a program while the package\'s placeholder stands there', async () => {
        realFs.writeFileSync(path.join(binFolder(), 'claude.exe'), 'echo "Error: native binary not installed."\n');
        expect(await sentTags('cmdTargetInUse')).toMatchObject({ output_class: 'file_in_use', shim_program_state: 'not_a_program' });
      });

      // cmd answers "Access is denied." for a program file with nothing in it, which reads permission_denied.
      it('reads the shim for a launch that never started with permission_denied, and says an empty program is no program', async () => {
        realFs.writeFileSync(path.join(binFolder(), 'claude.exe'), '');
        expect(await sentTags('cmdTargetEmpty')).toMatchObject({ output_class: 'permission_denied', batch_shim: 'resolves', shim_program_state: 'not_a_program' });
      });

      it('gives a .ps1 npm did not write no word from the batch reader', async () => {
        realFs.writeFileSync(ps1Head(), "# my own wrapper\r\nSet-Location $HOME\r\n& 'D:\\tools\\claude.exe' @args\r\n");
        const tags = await sentTags('pwsh7TargetMissing');
        expect(tags).toMatchObject({ command_head_kind: 'ps1', shim_program_state: 'unknown' });
        expect(tags).not.toHaveProperty('batch_shim');
      });

      it.each(['pwsh7TargetMissing', 'powershell51TargetMissingNarrow'] as const)('is set aside for a .ps1 head after an update cut short (%s)', async (capture) => {
        realFs.writeFileSync(path.join(binFolder(), 'claude.exe.old.1797443210123'), 'MZ old');
        expect(await sentTags(capture)).toMatchObject({
          output_class: 'command_not_found',
          command_head_kind: 'ps1',
          batch_shim: 'target_missing',
          shim_program_state: 'set_aside',
        });
      });

      it.each([
        ['with its folder there', false],
        ['with its folder gone too', true],
      ])('is missing, %s, when nothing was set aside', async (_label, folderGone) => {
        if (folderGone) realFs.rmSync(binFolder(), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        expect(await sentTags('pwsh7TargetMissing')).toMatchObject({ shim_program_state: 'missing' });
      });
    });

    it('does not take an agent\'s own words about a file in use for the shell\'s', () => {
      const output = 'I saw that The process cannot access the file because it is being used by another process.\r\n| The term \'x\' is not recognized as a name of a cmdlet\r\n';
      expect(classifyLaunchOutput(output)).toBe('other');
    });
  });
  // Sentry DESKTOP-2J: a launch whose output matched no class ended with
  // `output_class=other`, and a shell refusing the typed line reads the same as
  // an agent that started and left. Only the shell's own error record tells them
  // apart, and only a fixed word leaves.
  // Sentry DESKTOP-3Q on 0.66.0: PowerShell said a term was not recognized with the
  // head present on disk, and the report could not say which term. The captures are
  // real PowerShell 7.7, 5.1 and cmd output (`tests/fixtures/launch-output-captures.json`).
  describe('a term PowerShell or cmd could not run', () => {
    const typedLines = launchCaptures.windowsTermTypedLines;

    it.each([
      { label: 'PowerShell 7 missing its head', output: launchCaptures.pwsh7MissingHead, typedLine: typedLines.pwsh7MissingHead, word: 'head' },
      { label: 'PowerShell 5.1 missing its head, its error wrapped', output: launchCaptures.powershell51MissingHead, typedLine: typedLines.powershell51MissingHead, word: 'head' },
      { label: 'cmd missing a bare head', output: launchCaptures.cmdMissingBareHead, typedLine: typedLines.cmdMissingBareHead, word: 'head' },
      { label: 'PowerShell 7 given the head with its front lost', output: launchCaptures.pwsh7BareHeadFrontLost, typedLine: typedLines.pwsh7BareHeadFrontLost, word: 'head_tail' },
      { label: 'PowerShell 7 given the line in two pieces', output: launchCaptures.pwsh7SplitLine, typedLine: typedLines.pwsh7SplitLine, word: 'line_piece' },
      { label: 'PowerShell 5.1 given the line in two pieces', output: launchCaptures.powershell51SplitLine, typedLine: typedLines.powershell51SplitLine, word: 'line_piece' },
      {
        label: 'a term none of the typed line holds',
        output: launchCaptures.pwsh7MissingHead,
        typedLine: 'Clear-Host; & "C:\\Program Files\\Agent\\agent.exe" --permission-mode auto "Fix the export button on the invoices page"',
        word: 'other',
      },
    ])('says $word for $label', ({ output, typedLine, word }) => {
      expect(classifyLaunchOutput(output)).toBe('command_not_found');
      expect(unrecognizedTermOf(output, typedLine)).toBe(word);
      expect(launchOutputDetailTags(output, 'command_not_found', undefined, { typedLine })).toEqual({ unrecognized_term: word });
    });

    // A command cmd runs at its own start and cannot find, as a failing `AutoRun` is. The agent ran in one
    // capture and runs in the other, so the refusal must not stand in for how the launch went. On 0.72.0 it
    // did, and read the same as a shim whose program is gone (`command_not_found`, `other`).
    it.each([
      ['cmdStartupCommandMissing', 'agent_exited'],
      ['cmdStartupCommandMissingHolding', 'agent_running'],
    ] as const)('does not let a refusal from before the typed line ran decide %s', (name, otherFrom) => {
      const typed = { typedLine: launchCaptures.cmdLaunchTypedLines.cmdStartupCommandMissing };
      expect(classifyLaunchOutput(launchCaptures[name], undefined, null, typed)).toBe('other');
      expect(launchOutputDetailTags(launchCaptures[name], 'other', undefined, typed)).toMatchObject({ other_from: otherFrom, startup_refused: 'yes' });
    });

    it('still reads a shim\'s missing program behind such a refusal', () => {
      const missing = launchCaptures.cmdShimTargetMissing;
      const typed = {
        typedLine: launchCaptures.cmdLaunchTypedLines.cmdShimTargetMissing,
        shimPrograms: () => ['C:\\Users\\Public\\kcap\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe'],
      };
      const output = `'missing-startup-tool' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n\r\n${missing}`;
      expect(classifyLaunchOutput(output, undefined, null, typed)).toBe('command_not_found');
      expect(launchOutputDetailTags(output, 'command_not_found', undefined, typed)).toEqual({ unrecognized_term: 'shim_program' });
    });

    it('sends no startup_refused for a launch whose shell started clean', () => {
      const typed = { typedLine: launchCaptures.cmdLaunchTypedLines.cmdStartupCommandMissing };
      expect(launchOutputDetailTags(launchCaptures.cmdPrintedAndExited, 'other', undefined, typed)).not.toHaveProperty('startup_refused');
    });

    // Each line below is put into the real cmdStartupCommandMissing capture, in place of the refusal
    // it was recorded with (ahead of the clear) or of the agent's line (after it).
    describe('a cmd refusal line, by where it was printed', () => {
      const capture = launchCaptures.cmdStartupCommandMissing;
      const typed = { typedLine: launchCaptures.cmdLaunchTypedLines.cmdStartupCommandMissing };
      const FOREIGN_TERM = "'missing-startup-tool' is not recognized as an internal or external command,\r\noperable program or batch file.";
      const ENDING_LINE = 'Something the agent printed';
      const CMD_LINES = [
        ['Access is denied.', 'permission_denied'],
        ['The system cannot find the path specified.', 'no_such_file'],
        ['The process cannot access the file because it is being used by another process.', 'file_in_use'],
        ["This version of C:\\Users\\dev\\claude.exe is not compatible with the version of Windows you're running. Check your computer's system information and then contact the software publisher.", 'exec_format'],
      ] as const;

      function replaced(recorded: string, recordedLine: string, line: string): string {
        expect(recorded).toContain(recordedLine);
        return recorded.replace(recordedLine, () => line);
      }
      const startupLine = (line: string): string => replaced(capture, FOREIGN_TERM, line);
      const endingLine = (line: string): string => replaced(capture, ENDING_LINE, line);

      it.each(CMD_LINES)('passes over "%s" printed ahead of the clear, and says so', (line) => {
        const output = startupLine(line);
        expect(classifyLaunchOutput(output, undefined, null, typed)).toBe('other');
        expect(launchOutputDetailTags(output, 'other', undefined, typed)).toMatchObject({ other_from: 'agent_exited', startup_refused: 'yes' });
      });

      it.each(CMD_LINES)('still reads "%s" after the clear, and with no clear at all, as %s', (line, outputClass) => {
        expect(classifyLaunchOutput(endingLine(line), undefined, null, typed)).toBe(outputClass);
        expect(classifyLaunchOutput(`${line}\r\n`, undefined, null, typed)).toBe(outputClass);
      });

      it('still reads a foreign term after the clear, and with no clear at all', () => {
        expect(classifyLaunchOutput(endingLine(FOREIGN_TERM), undefined, null, typed)).toBe('command_not_found');
        expect(classifyLaunchOutput(`${FOREIGN_TERM}\r\n`, undefined, null, typed)).toBe('command_not_found');
        expect(launchOutputDetailTags(`${FOREIGN_TERM}\r\n`, 'command_not_found', undefined, typed)).toEqual({ unrecognized_term: 'other' });
      });

      it('does not pass over a refusal of the term the typed line runs, ahead of the clear', () => {
        const headRefusal = "'C:\\Users\\Public\\kcap\\npm\\claude.cmd' is not recognized as an internal or external command,\r\noperable program or batch file.";
        const output = startupLine(headRefusal);
        expect(classifyLaunchOutput(output, undefined, null, typed)).toBe('command_not_found');
        expect(launchOutputDetailTags(output, 'command_not_found', undefined, typed)).toEqual({ unrecognized_term: 'head' });
      });

      describe('on an SSH host, where no shell prints cmd\'s lines', () => {
        const POWERSHELL_NOT_A_PROGRAM = "Program 'claude.exe' failed to run: The specified executable is not a valid application for this OS platform.\r\n";

        it.each([...CMD_LINES, [FOREIGN_TERM, 'command_not_found']] as const)('reads "%s" as other, and as %s on a local session', (line, outputClass) => {
          const output = `${line}\r\n`;
          expect(classifiedOutputOf(session({ resuming: false }), output).outputClass).toBe(outputClass);
          expect(classifiedOutputOf(session({ resuming: false, hostId: 'host-1' }), output).outputClass).toBe('other');
        });

        it('still reads the line PowerShell prints, which runs on Linux too', () => {
          expect(classifiedOutputOf(session({ resuming: false, hostId: 'host-1' }), POWERSHELL_NOT_A_PROGRAM).outputClass).toBe('exec_format');
        });
      });
    });

    it('sends no unrecognized_term for a refused term that is only spaces', () => {
      const cmdTyped = 'cls & "C:\\Users\\dev\\claude.exe" --x';
      const cmdSpaces = "'   ' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n";
      const powershellTyped = 'Clear-Host; & "C:\\Users\\dev\\claude.exe" --x';
      const powershellSpaces = "&: The term '   ' is not recognized as a name of a cmdlet, function, script file, or executable program.\r\n";
      for (const [output, typedLine] of [[cmdSpaces, cmdTyped], [powershellSpaces, powershellTyped]]) {
        expect(classifyLaunchOutput(output)).toBe('command_not_found');
        expect(unrecognizedTermOf(output, typedLine)).toBeNull();
        expect(launchOutputDetailTags(output, 'command_not_found', undefined, { typedLine })).toEqual({});
      }
    });

    // PowerShell's error record from a profile, ahead of the clear, says nothing of how the launch ended.
    it.each([
      ['PowerShell 7', launchCaptures.pwsh7PrintedAndExited],
      ['PowerShell 5.1', launchCaptures.powershell51PrintedAndExited],
    ])('does not read a profile\'s error record ahead of the clear as the shell refusing the launch (%s)', (_label, exited) => {
      const profileRecord = [
        "oh-my-posh : The term 'oh-my-posh' is not recognized as the name of a cmdlet, function, script file, or operable program.",
        '+ CategoryInfo          : ObjectNotFound: (oh-my-posh:String) [], CommandNotFoundException',
        '+ FullyQualifiedErrorId : CommandNotFoundException',
        '',
        '',
      ].join('\r\n');
      const clean = launchOutputDetailTags(exited, 'other');
      expect(clean.other_from).not.toBe('shell');
      // Drawn at the top of the screen the capture starts with, as a profile prints it before the prompt.
      const withRecord = exited.replace('\u001b[H', () => `\u001b[H${profileRecord}`);
      expect(withRecord).not.toBe(exited);
      expect(launchOutputDetailTags(withRecord, 'other').other_from).toBe(clean.other_from);
    });

    describe('a shim\'s program as the shell printed it', () => {
      const typedLine = 'cls & "C:\\Users\\dev\\npm\\claude.cmd" --x';
      const shimPrograms = (): string[] => ['C:\\Users\\dev\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe'];
      const refusalOf = (term: string): string => `'${term}' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n`;

      it.each([
        ['lower case', 'c:\\users\\dev\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe'],
        ['upper case', 'C:\\USERS\\DEV\\NPM\\NODE_MODULES\\@ANTHROPIC-AI\\CLAUDE-CODE\\BIN\\CLAUDE.EXE'],
        ['forward slashes', 'C:/Users/dev/npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe'],
        ['a doubled backslash', 'C:\\Users\\dev\\npm\\\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe'],
      ])('matches it printed in %s', (_label, term) => {
        expect(unrecognizedTermOf(refusalOf(term), typedLine, { shimPrograms })).toBe('shim_program');
      });

      it('does not match a program the shim does not name', () => {
        expect(unrecognizedTermOf(refusalOf('C:\\Users\\dev\\npm\\other.exe'), typedLine, { shimPrograms })).toBe('other');
      });
    });

    it('leaves a PowerShell 5.1 record start with no end row as it is', () => {
      const output = "oh-my-posh : The term 'oh-my-posh' is not recognized as the name of a cmdlet\r\nKilled\r\n";
      expect(classifyLaunchOutput(output)).toBe('killed');
    });

    it('reads a single-quoted head the way it reads a double-quoted one', () => {
      const output = "&: The term 'C:\\Users\\dev\\agent\\claude.exe' is not recognized as a name of a cmdlet.\r\n";
      expect(unrecognizedTermOf(output, "Clear-Host; & 'C:\\Users\\dev\\agent\\claude.exe' --x")).toBe('head');
      expect(unrecognizedTermOf(output, "Clear-Host; & 'D:\\C:\\Users\\dev\\agent\\claude.exe' --x")).toBe('head_tail');
    });

    const POWERSHELL_TERM = (term: string): string =>
      `${term}: The term '${term}' is not recognized as a name of a cmdlet, function, script file, or executable program.\r\n`;

    it('reads a piece of a line whose double-quoted head never closes as a line piece, and a stranger as other', () => {
      const typedLine = 'Clear-Host; & "C:\\Users\\dev\\agent\\claude.exe --x auto';
      expect(unrecognizedTermOf(POWERSHELL_TERM('auto'), typedLine)).toBe('line_piece');
      expect(unrecognizedTermOf(POWERSHELL_TERM('nothere'), typedLine)).toBe('other');
    });

    it('reads a cmd term that carries the double quotes it was typed in as the head', () => {
      const output = '\'"C:\\Users\\dev\\agent\\claude.exe"\' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n';
      expect(unrecognizedTermOf(output, 'cls & "C:\\Users\\dev\\agent\\claude.exe" --x')).toBe('head');
    });

    it('reads a short piece that also ends the head as a line piece, not a tail of the head', () => {
      const typedLine = 'Clear-Host; & "C:\\Users\\dev\\agent\\claude.exe" --permission-mode auto';
      expect(unrecognizedTermOf(POWERSHELL_TERM('e'), typedLine)).toBe('line_piece');
    });

    it('reads a term found only inside the head as other', () => {
      expect(unrecognizedTermOf(POWERSHELL_TERM('agent'), 'Clear-Host; & "C:\\Users\\dev\\agent\\claude.exe" --x')).toBe('other');
    });

    // Sentry DESKTOP-3Q on 0.69.0 read `other` with the head present. A front loss
    // inside `Clear-Host` names what is left of that word, then runs the head, and
    // only the prelude holds that text, which the classifier never searched.
    // The captured head, head tail and line piece cases are the `it.each` above.
    it('reads a piece of the clear prelude as prelude, and still reads a head tail and a line piece as before', () => {
      const typedLine = 'Clear-Host; & "C:\\Users\\dev\\agent\\claude.exe" --permission-mode auto';
      expect(unrecognizedTermOf(POWERSHELL_TERM('ear-Host'), typedLine)).toBe('prelude');
      expect(unrecognizedTermOf(POWERSHELL_TERM('Clear-Host'), typedLine)).toBe('prelude');
      expect(launchOutputDetailTags(POWERSHELL_TERM('ear-Host'), 'command_not_found', undefined, { typedLine })).toEqual({ unrecognized_term: 'prelude' });

      expect(unrecognizedTermOf(POWERSHELL_TERM('auto'), typedLine)).toBe('line_piece');
      // `e` is in `Clear-Host` too; a piece after the head is still read first.
      expect(unrecognizedTermOf(POWERSHELL_TERM('e'), typedLine)).toBe('line_piece');
      const bareHeadLine = 'Clear-Host; & C:\\Users\\dev\\agent\\claude.exe --x';
      expect(unrecognizedTermOf(POWERSHELL_TERM('Users\\dev\\agent\\claude.exe'), bareHeadLine)).toBe('head_tail');
    });

    it('reads a prelude piece when the line\'s double-quoted head never closes', () => {
      expect(unrecognizedTermOf(POWERSHELL_TERM('ear-Host'), 'Clear-Host; & "C:\\Users\\dev\\agent\\claude.exe --x')).toBe('prelude');
    });

    // A shell profile that names a missing tool prints the same sentence ahead of the launch.
    // The newest line that decides the class wins, even when it quotes no term at all.
    it('reads the term off the newest line that decides the class, never an older one', () => {
      const profileError = POWERSHELL_TERM('oh-my-posh');
      expect(unrecognizedTermOf(profileError + launchCaptures.pwsh7MissingHead, typedLines.pwsh7MissingHead)).toBe('head');

      const newestQuotesNone = `${profileError}sh: 1: node: not found\r\n`;
      expect(classifyLaunchOutput(newestQuotesNone)).toBe('command_not_found');
      expect(unrecognizedTermOf(newestQuotesNone, typedLines.pwsh7MissingHead)).toBeNull();
    });

    it('adds nothing for a shell that does not quote the term, with no typed line, or for a cmd head in a missing folder', () => {
      expect(unrecognizedTermOf('zsh: command not found: claude\r\n', 'clear; claude --x')).toBeNull();
      expect(unrecognizedTermOf(launchCaptures.pwsh7MissingHead, null)).toBeNull();
      expect(launchOutputDetailTags(launchCaptures.pwsh7MissingHead, 'command_not_found')).toEqual({});
      // cmd says "cannot find the path" when the head's folder is missing too, which is another class.
      expect(classifyLaunchOutput(launchCaptures.cmdMissingQuotedHead)).toBe('no_such_file');
      expect(launchOutputDetailTags(launchCaptures.cmdMissingQuotedHead, 'no_such_file', undefined, { typedLine: typedLines.cmdMissingQuotedHead })).toEqual({});
    });

    it('sends the word from a never-started launch, and nothing of the term or the line', async () => {
      const typedLine = typedLines.pwsh7MissingHead;
      reportSessionLaunchFailure({
        session: session({ shell: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', typedLine, agentCliPath: null }),
        stage: 'never_started',
        readOutput: async () => launchCaptures.pwsh7MissingHead,
      });
      await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
      const tags = reportHandledError.mock.calls[0][1];
      expect(tags).toMatchObject({ output_class: 'command_not_found', unrecognized_term: 'head' });
      const sent = JSON.stringify(reportHandledError.mock.calls[0]);
      for (const piece of ['claude.exe', '.local', 'invoices', '6f1d7c2e']) expect(sent).not.toContain(piece);
    });
  });

  // Sentry DESKTOP-7Q: an agent left early, the person typed a word at the bare PowerShell
  // prompt, and the report blamed the word. The bytes are the committed PowerShell captures:
  // an agent that printed and left, then the shell's own refusal of a word typed after it.
  describe('a word a person typed after the agent left', () => {
    const TYPED_LINE = "Clear-Host; & \"C:\\Users\\dev\\.local\\bin\\claude.exe\" --permission-mode auto \"Fix the export button\"";
    const AGENT_FAILURE = "error: unknown option '--made-up'";

    /** The refusal a capture ends on, its prompt included, naming `word` instead of the word it was recorded with. */
    function refusalOf(capture: string, recordedWord: string, word: string): string {
      const refusal = capture.slice(capture.lastIndexOf(`${recordedWord}`, capture.lastIndexOf("The term '")));
      expect(refusal).toContain(`The term '${recordedWord}' is not recognized`);
      return `${word}\r\n${refusal.replaceAll(recordedWord, word)}`;
    }

    const shells = [
      {
        label: 'PowerShell 7',
        exited: launchCaptures.pwsh7PrintedAndExited,
        refusal: (word: string) => refusalOf(launchCaptures.pwsh7SplitLine, 'auto', word),
        otherFromBehindAListing: { other_from: 'agent_exited' },
      },
      {
        label: 'PowerShell 5.1',
        exited: launchCaptures.powershell51PrintedAndExited,
        refusal: (word: string) => refusalOf(launchCaptures.powershell51SplitLine, 'auto', word),
        otherFromBehindAListing: { other_from: 'unknown', other_unknown_by: 'user_typed' },
      },
    ];

    async function sentTags(output: string, overrides: Partial<ManagedSession> = {}): Promise<Record<string, string>> {
      reportSessionLaunchFailure({
        session: session({ shell: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', typedLine: TYPED_LINE, agentCliPath: null, hasUserInput: true, ...overrides }),
        stage: 'agent_exited',
        readOutput: async () => output,
      });
      await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
      return reportHandledError.mock.calls[0][1];
    }

    describe.each(shells)('$label', ({ exited, refusal, otherFromBehindAListing }) => {
      it('reads the agent\'s own failure line, not the word', async () => {
        const tags = await sentTags(exited.replace('Something the agent printed', AGENT_FAILURE) + refusal('mistyped'));
        expect(tags).toMatchObject({ output_class: 'unknown_option', user_input: 'yes' });
        expect(tags).not.toHaveProperty('unrecognized_term');
        expect(JSON.stringify(reportHandledError.mock.calls[0])).not.toContain('mistyped');
      });

      it('reads other when the agent named no failure, and never says the shell refused the launch', async () => {
        const tags = await sentTags(exited + refusal('mistyped'));
        expect(tags.output_class).toBe('other');
        expect(tags.other_from).not.toBe('shell');
      });

      it('reads the agent\'s own failure line behind several typed words', async () => {
        const words = ['mistyped', 'misspelled', 'mistaken'].map(refusal).join('');
        const tags = await sentTags(exited.replace('Something the agent printed', AGENT_FAILURE) + words);
        expect(tags.output_class).toBe('unknown_option');
      });

      it('never says the shell refused the launch once a later command printed more than the final lines', async () => {
        const prompt = exited.slice(exited.lastIndexOf('PS '));
        const listing = Array.from({ length: 15 }, (_unused, index) => `listed-file-${index}.txt\r\n`).join('');
        const tags = await sentTags(`${exited}${refusal('mistyped')}Get-ChildItem\r\n${listing}${prompt}`);
        // PowerShell 7's one-line error leaves nothing that reads as a refusal of the launch. 5.1's error record does.
        expect(tags).toMatchObject({ output_class: 'other', ...otherFromBehindAListing });
      });

      it('still reads command_not_found for a word of the typed line', async () => {
        expect(await sentTags(exited + refusal('auto'))).toMatchObject({ output_class: 'command_not_found', unrecognized_term: 'line_piece' });
      });

      it('still reads command_not_found when nobody typed, and when the typed line is unknown', async () => {
        const output = exited + refusal('mistyped');
        expect(await sentTags(output, { hasUserInput: undefined })).toMatchObject({ output_class: 'command_not_found', unrecognized_term: 'other', user_input: 'no' });
        reportHandledError.mockClear();
        resetLaunchReports();
        expect((await sentTags(output, { typedLine: null })).output_class).toBe('command_not_found');
      });
    });

    it('names the term of the older line that decides once the typed word is passed over', async () => {
      const [{ exited, refusal }] = shells;
      expect(await sentTags(exited + refusal('auto') + refusal('mistyped'))).toMatchObject({ output_class: 'command_not_found', unrecognized_term: 'line_piece' });
    });

    it('says why it cannot tell who wrote the ending when only the typed word\'s error record is left', async () => {
      expect(await sentTags(shells[1].exited + shells[1].refusal('mistyped'))).toMatchObject({ output_class: 'other', other_from: 'unknown', other_unknown_by: 'user_typed' });
    });

    const POSIX_TYPED_LINE = "clear; '/home/dev/.local/bin/claude' --permission-mode auto 'Fix the export button'";
    it.each([
      ['cmd', "'mistyped' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n", 'cls & "C:\\Users\\dev\\claude.exe" --x', 'other'],
      // cmd keeps the quotes around the term, and the line it was typed from may have none.
      ['cmd refusing the launch\'s own quoted head', "'\"C:\\Users\\dev\\claude.exe\"' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n", 'cls & C:\\Users\\dev\\claude.exe --x', 'command_not_found'],
      ['zsh', 'zsh: command not found: mistyped\r\n', POSIX_TYPED_LINE, 'other'],
      ['bash', 'bash: mistyped: command not found\r\n', POSIX_TYPED_LINE, 'other'],
      ['bash naming the head by its file name', 'bash: claude: command not found\r\n', POSIX_TYPED_LINE, 'command_not_found'],
      ['zsh naming no term', 'zsh: command not found:\r\n', POSIX_TYPED_LINE, 'command_not_found'],
      // Claude's hooks in Git Bash, never the person (DESKTOP-76).
      ['Git Bash with no node for a hook', '/usr/bin/bash: line 1: node: command not found\r\n', TYPED_LINE, 'command_not_found'],
    ])('reads %s', async (_label, output, typedLine, outputClass) => {
      expect((await sentTags(output, { typedLine })).output_class).toBe(outputClass);
    });
  });

  // Sentry DESKTOP-76 on 0.71.0: a Claude started from Windows PowerShell 5.1 on
  // Windows 10 read `command_not_found` with no `unrecognized_term`, so the deciding
  // line was a POSIX shell's. Claude runs its hooks in Git Bash, and with no node on
  // the PATH it inherited every `node <bridge>` hook failed with bash's own line.
  describe('a program a POSIX shell could not find', () => {
    /** The line Git Bash printed under a real Claude Code 2.1.340 whose hook found no node. */
    const MEASURED_GIT_BASH_LINE = '/usr/bin/bash: line 1: node: command not found';
    const POSIX_TYPED_LINE = "clear; '/home/dev/.local/bin/claude' --permission-mode auto 'Fix the export button'";
    const WINDOWS_TYPED_LINE = launchCaptures.windowsTermTypedLines.powershell51HookNodeMissing;

    // The real capture (`scripts/probe-claude-hook-node.js`). Windows 11's ConPTY passes
    // the alt screen, so this launch logs agent_ran and is never reported; it draws the
    // hook's line with a move to column 3, which leaves it on the row above. Windows 10's
    // ConPTY passes no alt screen, and the incident's report shows its render did set the
    // line apart. What the capture proves is the line itself.
    it('holds the line Git Bash printed for the captured PowerShell Claude whose hooks found no node', () => {
      const output = launchCaptures.powershell51HookNodeMissing;
      expect(output).toContain(MEASURED_GIT_BASH_LINE);
      expect(output).toContain('\x1b[?1049h');
      expect(unrecognizedTermOf(output, WINDOWS_TYPED_LINE)).toBeNull();
    });

    it.each([
      ['the measured Git Bash line', `${MEASURED_GIT_BASH_LINE}\r\n`, WINDOWS_TYPED_LINE, 'node'],
      ['bash naming node', 'bash: node: command not found\r\n', POSIX_TYPED_LINE, 'node'],
      ['dash naming node.exe', 'sh: 1: node.exe: not found\r\n', POSIX_TYPED_LINE, 'node'],
      ['zsh naming node', 'zsh: command not found: node\r\n', POSIX_TYPED_LINE, 'node'],
      ['bash naming the head whole', 'bash: /home/dev/.local/bin/claude: command not found\r\n', POSIX_TYPED_LINE, 'head'],
      ['zsh naming the head by its file name', 'zsh: command not found: claude\r\n', POSIX_TYPED_LINE, 'head'],
      ['bash naming another program', 'bash: jq: command not found\r\n', POSIX_TYPED_LINE, 'other'],
    ])('says what %s names', (_label, output, typedLine, word) => {
      expect(classifyLaunchOutput(output)).toBe('command_not_found');
      expect(unrecognizedTermOf(output, typedLine)).toBeNull();
      expect(missingProgramOf(output, typedLine)).toBe(word);
      expect(launchOutputDetailTags(output, 'command_not_found', undefined, { typedLine })).toEqual({ missing_program: word });
    });

    // Ties the tags to the classifier: whatever line made a real capture read
    // `command_not_found`, one of the two term tags names it, so a launch report
    // with that class never arrives with neither (DESKTOP-76's shape).
    it('names the term in every real capture that reads command_not_found', () => {
      const fallbackTypedLine = "clear; 'claude' --permission-mode auto 'Fix the export button'";
      const typedLines: Record<string, string> = launchCaptures.windowsTermTypedLines;
      const checked: string[] = [];
      for (const [name, capture] of Object.entries(launchCaptures)) {
        if (typeof capture !== 'string') continue;
        const typedLine = typedLines[name] ?? fallbackTypedLine;
        if (classifyLaunchOutput(capture, undefined, null, { typedLine }) !== 'command_not_found') continue;
        const named = unrecognizedTermOf(capture, typedLine) ?? missingProgramOf(capture, typedLine);
        expect(named, name).not.toBeNull();
        checked.push(name);
      }
      expect(checked).toEqual(expect.arrayContaining(['gitBashMissingBareHead', 'gitBashHookNodeMissing', 'cmdMissingBareHead']));
    });

    // Real Git Bash, from a whole pty stream with its clear and prompt
    // (`gitBashSource` in the fixture), not a lone line.
    it.each([
      ['gitBashMissingBareHead', 'head'],
      ['gitBashHookNodeMissing', 'node'],
    ] as const)('reads %s from real Git Bash as %s', (name, word) => {
      const typedLine = launchCaptures.windowsTermTypedLines[name];
      expect(classifyLaunchOutput(launchCaptures[name])).toBe('command_not_found');
      expect(launchOutputDetailTags(launchCaptures[name], 'command_not_found', undefined, { typedLine })).toEqual({ missing_program: word });
    });

    // The prelude reasserts account variables in each value form (`buildEnvReassertPrelude`),
    // so the head sits past them. Reduced to `^clear; ` the head would read as `export`.
    it.each([
      ['bash naming a bare head', 'bash: claude: command not found\r\n', 'claude'],
      ['Git Bash naming the head by its path', '/usr/bin/bash: line 1: /home/dev/.local/bin/claude: command not found\r\n', "'/home/dev/.local/bin/claude'"],
    ])('finds the head past an export prelude in all three value forms, for %s', (_label, output, head) => {
      const typedLine = `clear; export ANTHROPIC_API_KEY='k'\\''x'; export ACME_HOME="/home/dev/a b"; export ACME_MODE=bare; ${head} --resume x`;
      expect(missingProgramOf(output, typedLine)).toBe('head');
    });

    it('says nothing for a zsh line that names no term, though it is a command_not_found', () => {
      const output = 'zsh: command not found:\r\n';
      expect(classifyLaunchOutput(output)).toBe('command_not_found');
      expect(missingProgramOf(output, POSIX_TYPED_LINE)).toBeNull();
    });

    // Sentry DESKTOP-3Q on 0.73.1: a macOS zsh start through a launcher file, which has no typed
    // line, read `command_not_found` twice and named nothing.
    describe('with no typed line, as a launcher file and an SSH host have none', () => {
      const HEAD = '/Users/dev/.local/bin/claude';
      const LINES = [
        ['zsh naming node', 'zsh: command not found: node\r\n', 'node'],
        ['zsh naming the head', 'zsh: command not found: claude\r\n', 'head'],
        ['zsh naming another program', 'zsh: command not found: secret-tool\r\n', 'other'],
        ['bash naming node', 'bash: line 1: node: command not found\r\n', 'node'],
        ['bash naming the head whole', `bash: ${HEAD}: command not found\r\n`, 'head'],
        ['bash naming another program', 'bash: secret-tool: command not found\r\n', 'other'],
        ['dash naming node', 'sh: 1: node: not found\r\n', 'node'],
        ['dash naming the head', 'sh: 1: claude: not found\r\n', 'head'],
        ['dash naming another program', 'sh: 1: secret-tool: not found\r\n', 'other'],
      ] as const;

      it.each(LINES)('sends one word for %s, from a launcher start and from a host, and no term', async (_label, output, word) => {
        for (const overrides of [{ launcherUsed: true }, { hostId: 'host-1' }]) {
          reportHandledError.mockClear();
          resetLaunchReports();
          reportSessionLaunchFailure({
            session: session({ shell: '/bin/zsh', typedLine: null, agentCliPath: HEAD, ...overrides }),
            stage: 'never_started',
            readOutput: async () => output,
          });
          await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
          const tags = reportHandledError.mock.calls[0][1];
          expect(tags).toMatchObject({ output_class: 'command_not_found', missing_program: word });
          expect(tags).not.toHaveProperty('unrecognized_term');
          const sent = JSON.stringify(reportHandledError.mock.calls[0]);
          for (const piece of ['secret-tool', '.local', '/Users/dev']) expect(sent).not.toContain(piece);
        }
      });

      it('names node with no head recorded, and nothing else, since there is nothing to compare with', () => {
        expect(missingProgramOf('bash: node: command not found\r\n', null)).toBe('node');
        expect(missingProgramOf('bash: claude: command not found\r\n', null)).toBeNull();
        expect(missingProgramOf('zsh: command not found:\r\n', null, { commandHead: HEAD })).toBeNull();
      });

      // The launcher file's own words cannot be compared, so a person's typing cannot be told from them.
      it('lets a refusal decide though a person typed', () => {
        const typed = { typedLine: null, commandHead: HEAD, userTyped: true };
        expect(classifyLaunchOutput('zsh: command not found: mistyped\r\n', undefined, null, typed)).toBe('command_not_found');
      });

      it('passes over a profile\'s refusal ahead of the clear, and reads one after it', () => {
        const typed = { typedLine: null, commandHead: 'C:\\Users\\Public\\kcap\\npm\\claude.cmd' };
        const capture = launchCaptures.cmdStartupCommandMissing;
        expect(classifyLaunchOutput(capture, undefined, null, typed)).toBe('other');
        expect(launchOutputDetailTags(capture, 'other', undefined, typed)).toMatchObject({ startup_refused: 'yes' });
        const refusal = "'missing-startup-tool' is not recognized as an internal or external command,\r\noperable program or batch file.";
        const refusedAfterTheClear = capture.replace('Something the agent printed', () => refusal);
        expect(refusedAfterTheClear).not.toBe(capture);
        expect(classifyLaunchOutput(refusedAfterTheClear, undefined, null, typed)).toBe('command_not_found');
        // With no head there is nothing to compare with, so the refusal still decides.
        expect(classifyLaunchOutput(capture, undefined, null, { typedLine: null })).toBe('command_not_found');
        const headRefusal = capture.replace("'missing-startup-tool'", () => "'C:\\Users\\Public\\kcap\\npm\\claude.cmd'");
        expect(classifyLaunchOutput(headRefusal, undefined, null, typed)).toBe('command_not_found');
      });
    });

    it('says nothing for a term PowerShell quoted', () => {
      expect(missingProgramOf(launchCaptures.powershell51MissingHead, launchCaptures.windowsTermTypedLines.powershell51MissingHead)).toBeNull();
    });

    it('sends the word from a never-started launch, and nothing of the term or the line', async () => {
      reportSessionLaunchFailure({
        session: session({ shell: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', typedLine: WINDOWS_TYPED_LINE, agentCliPath: null }),
        stage: 'never_started',
        readOutput: async () => `${MEASURED_GIT_BASH_LINE}\r\nbash: secret-tool: command not found\r\n`,
      });
      await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ output_class: 'command_not_found', missing_program: 'other' });
      const sent = JSON.stringify(reportHandledError.mock.calls[0]);
      for (const piece of ['secret-tool', 'claude.exe', '.local', 'flag-settings']) expect(sent).not.toContain(piece);
    });
  });

  describe('output that named no cause', () => {
    const POWERSHELL_PARSER_ERROR = [
      '$ claude --resume Acme-migration-token',
      "At line:1 char:19",
      '+ claude --resume Acme-migration-token',
      '+                 ~~~~~~~~~~~~~~~~~~~~',
      "Unexpected token 'Acme-migration-token' in expression or statement.",
      '    + CategoryInfo          : ParserError: (:) [], ParentContainsErrorRecordException',
      '    + FullyQualifiedErrorId : UnexpectedToken',
      'PS C:\\project> ',
    ].join('\r\n');

    async function sentTags(output: string, overrides: Partial<ManagedSession> = {}): Promise<Record<string, string>> {
      reportSessionLaunchFailure({ session: session(overrides), stage: 'never_started', readOutput: async () => output });
      await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
      return reportHandledError.mock.calls[0][1];
    }

    it('says the shell wrote it when a PowerShell error record is there, and sends none of its text', async () => {
      const tags = await sentTags(POWERSHELL_PARSER_ERROR);
      expect(tags).toMatchObject({ output_class: 'other', other_from: 'shell' });
      expect(JSON.stringify(tags)).not.toContain('Acme');
    });

    it('says unknown for output with no such record', async () => {
      const tags = await sentTags('$ claude\r\nsomething the agent printed before it left\r\n$ ');
      expect(tags).toMatchObject({ output_class: 'other', other_from: 'unknown' });
    });

    it('does not take prose that names a record field for the record', async () => {
      const tags = await sentTags('$ claude\r\nlook for CategoryInfo : in the docs\r\n$ ');
      expect(tags).toMatchObject({ output_class: 'other', other_from: 'unknown' });
    });

    it('adds nothing when the output named a cause, which already says who wrote it', async () => {
      const tags = await sentTags(OUTPUT);
      expect(tags.output_class).toBe('command_not_found');
      expect(tags).not.toHaveProperty('other_from');
      expect(tags).not.toHaveProperty('clear_shape');
    });

    // What the shell's clear looked like, so a host that draws it some new way is named
    // by the first report (Sentry DESKTOP-2J could not say what came instead).
    describe('clear_shape', () => {
      const win10Pwsh = conptyWin10Captures.cells.find((cell) => cell.shell === 'pwsh7' && cell.conpty === 'inbox');
      const prompt = 'C:\\Users\\dev\\project>cls & "C:\\Users\\dev\\.local\\bin\\claude.EXE"\r\n';

      it('names Windows 10 inbox ConPTY\'s blank repaint', async () => {
        if (!win10Pwsh) throw new Error('test setup: Windows 10 pwsh cell missing from the fixture');
        expect(await sentTags(win10Pwsh.chunks.join(''))).toMatchObject({ output_class: 'other', clear_shape: 'blank_repaint' });
      });

      it('names rows of erases that no clear shape takes', async () => {
        const repaint = '\x1b[?25l\x1b[H' + '\x1b[K\r\n'.repeat(29) + '\x1b[K\x1b[6;1H';
        expect(await sentTags(prompt + repaint + 'agent text\r\n')).toMatchObject({ clear_shape: 'row_erases' });
      });

      it('names erase-scrollback (Windows 11 cmd)', async () => {
        expect(await sentTags(prompt + '\x1b[?25l\x1b[3J\x1b[Hagent text\r\n')).toMatchObject({ clear_shape: 'ed3' });
      });

      it('names erase-display (a POSIX clear)', async () => {
        expect(await sentTags('$ clear; claude\r\n\x1b[H\x1b[2J\x1b[3Jagent text\r\n')).toMatchObject({ clear_shape: 'ed2' });
      });

      it('says none when no clear came', async () => {
        expect(await sentTags('$ claude\r\nsomething the agent printed before it left\r\n$ ')).toMatchObject({ clear_shape: 'none' });
      });
    });

    it('adds nothing when the ring could not be read', () => {
      reportSessionLaunchFailure({ session: session(), stage: 'abandoned', readOutput: null });
      expect(reportHandledError.mock.calls[0][1]).not.toHaveProperty('other_from');
    });

    // Real bash, typed the launcher's line (`tests/fixtures/launch-output-captures.json`).
    // Every bash launch of Sentry DESKTOP-2J read `unknown` here.
    it('says the shell wrote it when bash refused the typed line and drew its prompt again', async () => {
      const tags = await sentTags(launchCaptures.bashShellRefusedLine);
      expect(tags).toMatchObject({ output_class: 'other', other_from: 'shell' });
      expect(JSON.stringify(tags)).not.toContain('unexpected EOF');
    });

    it('says the agent exited when the command printed and bash drew its prompt again', async () => {
      const tags = await sentTags(launchCaptures.bashCommandPrintedAndExited);
      expect(tags).toMatchObject({ output_class: 'other', other_from: 'agent_exited' });
      expect(JSON.stringify(tags)).not.toContain('Something the agent printed');
    });

    it('says the agent is running when the prompt never came back', async () => {
      const tags = await sentTags(launchCaptures.bashBypassWarningWaiting);
      expect(tags).toMatchObject({ output_class: 'other', other_from: 'agent_running' });
    });

    // A line wider than the terminal: zsh redraws it on rows of its own, echoes the
    // first key and steps back over it, and draws a `%` mark ahead of its prompt.
    it.each([
      ['bash', launchCaptures.wrappedBashPrintedAndExited, launchCaptures.wrappedBashRefusedLine, launchCaptures.wrappedBashHolding],
      ['zsh', launchCaptures.wrappedZshPrintedAndExited, launchCaptures.wrappedZshRefusedLine, launchCaptures.wrappedZshHolding],
    ])('reads a wrapped typed line under %s', (_shell, printedAndExited, refusedLine, holding) => {
      expect(otherFromOf(printedAndExited)).toBe('agent_exited');
      expect(otherFromOf(refusedLine)).toBe('shell');
      expect(otherFromOf(holding)).toBe('agent_running');
    });

    // Sentry DESKTOP-4Z on 0.69.0: a zsh launch on macOS read `unknown` with its handoff
    // clear found, and the report could not say why. Real zsh 5.9 for the two readings.
    describe('a zsh launch whose prompt is hard to read', () => {
      it('reads a line typed before zsh drew its prompt, since zsh draws the prompt and the line again', async () => {
        const tags = await sentTags(launchCaptures.zshTypeaheadBeforePrompt);
        expect(tags).toMatchObject({ output_class: 'other', other_from: 'agent_exited' });
        expect(tags).not.toHaveProperty('other_unknown_by');
        expect(shellAtBarePrompt(launchCaptures.zshTypeaheadBeforePrompt)).toBe(true);
      });

      it('says the prompt was too short behind a one-character theme prompt, and never judges the shell back at it', async () => {
        const tags = await sentTags(launchCaptures.zshOneCharPrompt);
        expect(tags).toMatchObject({ output_class: 'other', other_from: 'unknown', other_unknown_by: 'short_prompt' });
        expect(JSON.stringify(tags)).not.toContain('Something the agent printed');
        // Its newest line is exactly the prompt, and still not read: an idle agent's input row is a lone `❯` too.
        expect(shellAtBarePrompt(launchCaptures.zshOneCharPrompt)).toBe(false);
      });

      // The captures are Linux zsh, whose clear is `\x1b[H\x1b[2J\x1b[3J` (`ed2`). macOS's
      // terminfo sends `\x1b[3J\x1b[H\x1b[2J` (`ed3`, as DESKTOP-4Z read), which no capture
      // holds. The same bytes with only the clear reordered read the same.
      it.each([
        ['zshTypeaheadBeforePrompt', launchCaptures.zshTypeaheadBeforePrompt, { other_from: 'agent_exited' }],
        ['zshOneCharPrompt', launchCaptures.zshOneCharPrompt, { other_from: 'unknown', other_unknown_by: 'short_prompt' }],
      ])('reads %s the same behind the macOS clear order', (_name, output, expected) => {
        const LINUX_CLEAR = '\x1b[H\x1b[2J\x1b[3J';
        expect(output).toContain(LINUX_CLEAR);
        const macosClear = output.replaceAll(LINUX_CLEAR, '\x1b[3J\x1b[H\x1b[2J');
        const tags = launchOutputDetailTags(macosClear, 'other');
        expect(tags).toMatchObject({ ...expected, clear_shape: 'ed3' });
        if (!('other_unknown_by' in expected)) expect(tags).not.toHaveProperty('other_unknown_by');
      });
    });

    describe('other_unknown_by', () => {
      it.each([
        ['no handoff clear', '$ claude\r\nsomething the agent printed before it left\r\n$ ', 'no_handoff'],
        // The typeahead launch with zsh's prompt taken out: only the terminal's own echo of the line is left.
        ['a handoff clear with no prompt in front of the typed line', launchCaptures.zshTypeaheadBeforePrompt.replaceAll('dev-host% ', ''), 'no_echo'],
        ['a one-character prompt in front of it', launchCaptures.zshOneCharPrompt, 'short_prompt'],
        ['a one-character PowerShell prompt in front of its line', launchCaptures.pwsh7OneCharPrompt, 'short_prompt'],
        // ConPTY drew neither cmd's prompt nor its echo before `cls`, so nothing says the shell has not drawn another prompt since.
        ['cmd whose clear took the echo with it, with no prompt back', launchCaptures.cmdNoEchoHolding, 'echo_cleared'],
        ['cmd with no echo and a prompt that is not its folder', launchCaptures.cmdNoEchoPrintedAndExited.replaceAll('C:\\Users\\Public\\kcap>', '[dev] '), 'echo_cleared'],
        ['cmd that echoed its line after a prompt that is not its folder', launchCaptures.cmdPrintedAndExited.replaceAll('C:\\Users\\Public\\kcap>', '[dev] '), 'no_echo'],
      ])('says why other_from read unknown for %s', (_name, output, unknownBy) => {
        expect(launchOutputDetailTags(output, 'other')).toMatchObject({ other_from: 'unknown', other_unknown_by: unknownBy });
      });

      it('is sent beside no other answer', () => {
        for (const output of [launchCaptures.wrappedZshPrintedAndExited, launchCaptures.wrappedZshRefusedLine, launchCaptures.wrappedZshHolding, launchCaptures.pwsh7ParseRefused]) {
          const tags = launchOutputDetailTags(output, 'other');
          expect(tags.other_from).not.toBe('unknown');
          expect(tags).not.toHaveProperty('other_unknown_by');
        }
      });
    });

    // Sentry DESKTOP-5P and 2E on Arch, 0.72.0: a zsh that never ran the typed line read `no_handoff`, with
    // nothing about what it was showing instead. Real zsh 5.9; each question is a stand-in of ours.
    describe('newest_line', () => {
      it.each([
        ['a question that reads one key at a time', launchCaptures.zshQuestionKeepsWaiting, 'question'],
        ['a question the typed line was echoed after', launchCaptures.zshQuestionThenTypedLine, 'question'],
        ['a question printed under the typed line', launchCaptures.zshQuestionAfterTypedLine, 'question'],
        ['a question that took the typed line as its answer', launchCaptures.zshQuestionAteTypedLine, 'bare_prompt'],
        ['startup files that print nothing', launchCaptures.zshStartupHung, 'typed_line'],
        ['startup files stopped at a percentage', launchCaptures.zshProgress, 'text'],
        ['the typed line at a prompt that never ran it', 'dev-host% clear; eval "$(cat \'/tmp/kcap/session/launch.sh\')"\r\n', 'typed_line'],
        ['cmd at its prompt with no line typed', 'Microsoft Windows [Version 10.0.26300.10251]\r\n\r\nC:\\Users\\Public\\kcap>', 'bare_prompt'],
        // zsh marks a missing newline with a reverse-video `%` before it draws its prompt.
        ['zsh stopped between its newline mark and its prompt', 'Loading the theme\r\n\x1b[1m\x1b[7m%\x1b[27m\x1b[1m\x1b[0m      \r \r', 'text'],
        // The rest are written here, not captured: the shapes a question can end in.
        ['a line that ends in a colon and has ended', 'Installing these plugins:\r\n', 'text'],
        ['a colon still waiting', 'Password: ', 'question'],
        ['a choice in round brackets', 'Update now (y/N) ', 'question'],
        ['nothing at all', '\x1b[?2004h\r\n', 'none'],
      ])('reads %s as its own word', async (_name, output, newestLine) => {
        const tags = await sentTags(output);
        expect(tags).toMatchObject({ output_class: 'other', other_unknown_by: 'no_handoff', newest_line: newestLine });
        const sent = JSON.stringify(reportHandledError.mock.calls[0]);
        for (const text of ['theme', 'plugins', 'Installing', 'launch.sh', 'dev-host', 'kcap', 'Password', 'Update']) expect(sent).not.toContain(text);
      });

      // A 1.6 KB line echoed at 58 columns: ConPTY sends it as one row with no newline, and
      // PSReadLine draws it three times on that row. Cut before the clear that runs it.
      it('reads a long line ConPTY drew as one row as the typed line', async () => {
        const capture = launchCaptures.powershell51TargetMissingNarrow;
        const cutAt = capture.indexOf('\x1b[H\x1b[K');
        expect(cutAt).toBeGreaterThan(0);
        const output = capture.slice(0, cutAt);
        const typedLineEcho = launchCaptures.shimTargetTypedLines.powershell;

        expect(shellLineStateOf(output, typedLineEcho)).toBe('waiting');
        expect(await sentTags(output, { typedLineEcho })).toMatchObject({ newest_line: 'typed_line' });
      });

      // zsh breaks its echo with `\r` and an erase, so the last row holds none of the line's start.
      it.each([
        ['with what was typed', true, 'typed_line'],
        ['with nothing to compare', false, 'text'],
      ])('reads the last row of a line zsh wrapped, %s', async (_name, hasTypedLine, newestLine) => {
        const cutAt = launchCaptures.wrappedZshHolding.indexOf('\x1b[?2004l');
        expect(cutAt).toBeGreaterThan(0);
        const typedLineEcho = 'clear; \'/tmp/kcap/a-project-folder-with-a-long-name-so-the-typed-line-wraps-the-terminal/agent\' --append-system-prompt \'a policy long enough to wrap the line once more\'';

        const tags = await sentTags(launchCaptures.wrappedZshHolding.slice(0, cutAt), hasTypedLine ? { typedLineEcho } : {});

        expect(tags).toMatchObject({ newest_line: newestLine });
      });

      // The ring trimmed the front of the output, the line's start included. The last draw of
      // the same capture, cut from inside its task prompt.
      it.each([
        ['a long last row as the typed line', 'Fix the export', 'typed_line'],
        ['a last row under 12 characters as plain text', 'changed."', 'text'],
      ])('reads %s once the line\'s start is gone', async (_name, cutFrom, newestLine) => {
        const capture = launchCaptures.powershell51TargetMissingNarrow;
        const end = capture.indexOf('\x1b[H\x1b[K');
        const start = capture.lastIndexOf(cutFrom, end);
        expect(start).toBeGreaterThan(0);

        const tags = await sentTags(capture.slice(start, end), { typedLineEcho: launchCaptures.shimTargetTypedLines.powershell });

        expect(tags).toMatchObject({ newest_line: newestLine });
      });

      it('is sent beside no other answer', () => {
        for (const output of [launchCaptures.cmdNoEchoHolding, launchCaptures.zshOneCharPrompt, launchCaptures.wrappedZshHolding]) {
          expect(launchOutputDetailTags(output, 'other')).not.toHaveProperty('newest_line');
        }
      });
    });

    // Sentry DESKTOP-2E on 0.77.0 (#1424): a shell that may still run the typed line is waited on
    // past two minutes, and one that stopped short of it is not.
    describe('shellLineStateOf', () => {
      // Windows PowerShell 5.1 with a 150 s profile (scripts/probe-powershell-slow-shell-typed-line.js),
      // its folder replaced: the prompt came 3.4 s before the first key of the line was echoed.
      const HELD_POWERSHELL = '\x1b[?9001h\x1b[?1004h';
      const POWERSHELL_PROMPT_DRAWN = '\x1b[?25l\x1b[2J\x1b[m\x1b[HPS C:\\Users\\dev\\project>\x1b[1C\x1b]0;powershell.exe\x07\x1b[?25h';
      const FIRST_KEY_ECHOED = '\x1b[?25l\x1b[93mC\x1b[?25h';
      const WINDOWS_LINE = 'Clear-Host; & "C:\\Users\\dev\\claude.exe" --session-id x "Is the export button on the invoices page broken? Say what changed and why it broke"';

      /**
       * The line echoed after a prompt, cut into rows the width a terminal wrapped it to. Written
       * here, to end a row on the prompt's question mark. Real terminals do not all wrap this way:
       * ConPTY sends a wrapped echo as one row, and zsh breaks it with `\r` and an erase.
       */
      function echoedOver(columns: number, typedLine: string): string {
        const drawn = `PS C:\\Users\\dev> ${typedLine}`;
        const rows: string[] = [];
        for (let at = 0; at < drawn.length; at += columns) rows.push(drawn.slice(at, at + columns));
        return rows.join('\r\n');
      }

      it.each([
        ['nothing printed', '', 'waiting'],
        ['a PowerShell busy in its profile', HELD_POWERSHELL, 'waiting'],
        ['a banner', 'Windows PowerShell\r\nCopyright (C) Microsoft Corporation. All rights reserved.\r\n\r\n', 'waiting'],
        ['startup files stopped at a percentage', launchCaptures.zshProgress, 'waiting'],
        ['the line echoed before the prompt', launchCaptures.zshStartupHung, 'waiting'],
        ['the first key of the line echoed', HELD_POWERSHELL + POWERSHELL_PROMPT_DRAWN + FIRST_KEY_ECHOED, 'waiting'],
        ['a handoff with nothing after it', launchCaptures.wrappedBashHolding, 'waiting'],
        ['an agent at a question of its own', launchCaptures.bashBypassWarningWaiting, 'waiting'],
        ['a bare PowerShell prompt', HELD_POWERSHELL + POWERSHELL_PROMPT_DRAWN, 'stopped'],
        ['a question', launchCaptures.zshQuestionKeepsWaiting, 'stopped'],
        ['a question in front of the echoed line', launchCaptures.zshQuestionThenTypedLine, 'stopped'],
        ['a question under the echoed line', launchCaptures.zshQuestionAfterTypedLine, 'stopped'],
        ['a line PowerShell 7 refused', launchCaptures.pwsh7ParseRefused, 'stopped'],
        ['a line Windows PowerShell refused', launchCaptures.powershell51ParseRefused, 'stopped'],
      ])('reads %s', (_name, output, state) => {
        expect(shellLineStateOf(output)).toBe(state);
      });

      // A wrapped row ends wherever the terminal cut it, here on the prompt's own question mark.
      // Red-green: drop `typedLineEcho` from the call and the row reads as the shell's question.
      it('reads a line that wraps on its own question mark as the line, not a question', () => {
        const upToTheQuestion = WINDOWS_LINE.slice(0, WINDOWS_LINE.indexOf('?') + 1);
        const output = echoedOver(60, upToTheQuestion);
        expect(shellLineStateOf(output)).toBe('stopped');
        expect(shellLineStateOf(output, WINDOWS_LINE)).toBe('waiting');
      });

      // The same zsh echo, with what stands at its two ends replaced. zsh drew the second row's `s`
      // alone before the row, and that stray row kept the line from being joined.
      it.each([
        ['a question in front of it', 'dev-host% ', 'Update the theme now? [Y/n] ', 'stem-prompt', 'stem-prompt', 'stopped'],
        ['a short last row that ends on its own question mark', 'dev-host% ', 'dev-host% ', 'stem-prompt', 'stem?', 'waiting'],
      ])('joins a line zsh wrapped, with %s', (_name, prompt, promptShown, lastRowStart, lastRowShown, state) => {
        const capture = launchCaptures.wrappedZshHolding;
        const lastRowAt = capture.lastIndexOf(lastRowStart);
        expect(lastRowAt).toBeGreaterThan(0);
        expect(capture).toContain(prompt);
        const output = (capture.slice(0, lastRowAt) + lastRowShown).replace(prompt, promptShown);
        const typedLineEcho = `clear; '/tmp/kcap/a-project-folder-with-a-long-name-so-the-typed-line-wraps-the-terminal/agent' --append-sy${lastRowShown} 'a policy'`;

        expect(shellLineStateOf(output, typedLineEcho)).toBe(state);
      });

      it('still reads a question asked under a wrapped line', () => {
        expect(shellLineStateOf(`${echoedOver(60, WINDOWS_LINE)}\r\nUpdate the profile now? `, WINDOWS_LINE)).toBe('stopped');
      });

      // The refusals PowerShell printed under ConPTY, each cut before the prompt that followed, which
      // alone would read `stopped`. A parse error quotes only the piece around it, with no Clear-Host.
      const PARSE_REFUSED_LINE = 'Clear-Host; & "C:\\Program Files\\nodejs\\node.exe" \'C:\\Users\\Public\\kcap\\printsAndExits.cjs\' \'--prompt\' \'short\' )';

      function beforeTrailingPrompt(capture: string): string {
        const cutAt = capture.lastIndexOf('PS C:\\Users\\Public\\kcap>');
        expect(cutAt).toBeGreaterThan(0);
        return capture.slice(0, cutAt);
      }

      it.each([
        ['PowerShell 7', launchCaptures.pwsh7ParseRefused, '1 | ', '    '],
        ['Windows PowerShell', launchCaptures.powershell51ParseRefused, '+ ... e.exe"', 'e.exe"'],
      ])('knows the piece of our line %s quoted as refused', (_name, capture, quoteMark, unquoted) => {
        const output = beforeTrailingPrompt(capture);
        expect(output).toContain(quoteMark);

        expect(shellLineStateOf(output, PARSE_REFUSED_LINE)).toBe('stopped');
        expect(shellLineStateOf(output.replace(quoteMark, unquoted), PARSE_REFUSED_LINE)).toBe('waiting');
        expect(shellLineStateOf(output, 'Clear-Host; claude "another task"')).toBe('waiting');
      });

      // A splice: each capture's echoed line, then its error record. As captured, these lines ran
      // their Clear-Host before the error, which reads `waiting` at the handoff.
      it.each([
        ['PowerShell 7 on a file that is no program', launchCaptures.pwsh7NotAProgram],
        ['Windows PowerShell on a file that is no program', launchCaptures.powershell51NotAProgram],
        ['Windows PowerShell on a missing program', launchCaptures.powershell51MissingHead],
      ])('knows the whole line quoted by %s, with nothing to compare', (_name, capture) => {
        const echoEnd = capture.search(/\r\n|\x1b\[m\x1b\[H/);
        const recordStart = capture.indexOf('At line:1');
        const recordEnd = capture.lastIndexOf('PS C:\\');
        expect(echoEnd).toBeGreaterThan(0);
        expect(recordStart).toBeGreaterThan(echoEnd);
        expect(recordEnd).toBeGreaterThan(recordStart);
        expect(shellLineStateOf(capture.slice(0, recordEnd))).toBe('waiting');
        const output = `${capture.slice(0, echoEnd)}\r\n${capture.slice(recordStart, recordEnd)}`;
        expect(output).toContain('+ Clear-Host; ');

        expect(shellLineStateOf(output)).toBe('stopped');
        expect(shellLineStateOf(output.replace('+ Clear-Host; ', 'Clear-Host; '))).toBe('waiting');
      });

      // A slow profile can fail after our line was echoed, and its record quotes its own line.
      it.each([
        ['a profile\'s own failing line', '+ Import-Module posh-git'],
        ['an npm shim\'s line', '+   & "$basedir/node_modules/@anthropic-ai/claude-code/bin/claude.exe"  ...'],
        ['a piece of our line too short to tell apart', '+ ... \'short\' )'],
      ])('keeps waiting when PowerShell quotes %s', (_name, quotedRow) => {
        const output = `PS C:\\Users\\dev> ${PARSE_REFUSED_LINE}\r\nAt C:\\Users\\dev\\profile.ps1:3 char:1\r\n${quotedRow}\r\n+ ~~~~\r\n    + CategoryInfo          : ObjectNotFound\r\n`;

        expect(shellLineStateOf(output, PARSE_REFUSED_LINE)).toBe('waiting');
      });

      // The line's start lies further back than the usual tail, so only a tail sized to the line
      // finds the question it was echoed after.
      it('finds the question in front of a line longer than the tail', () => {
        const typedLineEcho = `clear; eval "$(cat '/tmp/kcap/session/launch.sh')" '${'fix the export button '.repeat(1_100)}'`;
        expect(typedLineEcho.length).toBeGreaterThan(20_000);
        const output = launchCaptures.zshQuestionThenTypedLine.replace(/clear; .*/, () => typedLineEcho);
        expect(output.length).toBeGreaterThan(typedLineEcho.length);

        expect(shellLineStateOf(output, typedLineEcho)).toBe('stopped');
      });

      // Output whose start the ring trimmed away holds no Clear-Host, only a piece of the line.
      it.each([
        ['a long piece of the line that ends on a question mark', 'Is the export button', 'waiting'],
        ['a piece under 12 characters as the shell\'s question', 'page broken?', 'stopped'],
      ])('reads %s once the line\'s start is gone', (_name, cutFrom, state) => {
        const upToTheQuestion = WINDOWS_LINE.slice(0, WINDOWS_LINE.indexOf('?') + 1);
        const start = upToTheQuestion.indexOf(cutFrom);
        expect(start).toBeGreaterThan(0);

        expect(shellLineStateOf(upToTheQuestion.slice(start), WINDOWS_LINE)).toBe(state);
      });
    });

    // Sentry DESKTOP-2J and 2E on 0.72.0: every cmd launch read `unknown` by `no_echo`, so one whose agent had
    // left and one still running read the same. cmd under ConPTY, in each way its echo survives `cls`.
    describe('a cmd launch', () => {
      const CAPTURED_PROMPT = 'C:\\Users\\Public\\kcap>';

      it.each([
        ['cmdPrintedAndExited', launchCaptures.cmdPrintedAndExited, 'agent_exited'],
        ['cmdHolding', launchCaptures.cmdHolding, 'agent_running'],
        ['cmdPromptOnlyHolding', launchCaptures.cmdPromptOnlyHolding, 'agent_running'],
        ['cmdNoEchoPrintedAndExited', launchCaptures.cmdNoEchoPrintedAndExited, 'agent_exited'],
        ['cmdShimTargetMissing', launchCaptures.cmdShimTargetMissing, 'shell'],
        ['cmdMissingQuotedHead', launchCaptures.cmdMissingQuotedHead, 'shell'],
        ['cmdMissingBareHead', launchCaptures.cmdMissingBareHead, 'shell'],
      ])('says who wrote %s', (_name, output, expected) => {
        const tags = launchOutputDetailTags(output, 'other');
        expect(tags).toMatchObject({ other_from: expected });
        expect(tags).not.toHaveProperty('other_unknown_by');
        const sent = JSON.stringify(tags);
        for (const text of ['Something the agent printed', 'invoices', 'kcap', 'claude']) expect(sent).not.toContain(text);
      });

      // A stand-in: cmd starts on a share only with its `DisableUNCCheck` registry value set, so the share's
      // prompt is put into a real capture.
      it('reads the prompt on a network share', () => {
        expect(otherFromOf(launchCaptures.cmdPrintedAndExited.replaceAll(CAPTURED_PROMPT, '\\\\fileserver\\projects>'))).toBe('agent_exited');
      });

      it('is still read as cmd when its task prompt holds another shell\'s clear', () => {
        const withPrompt = (output: string): string => {
          expect(output).toContain('"Fix the export');
          return output.replaceAll('"Fix the export', '"Do not type clear; or Clear-Host; but fix the export');
        };
        expect(otherFromOf(withPrompt(launchCaptures.cmdPrintedAndExited))).toBe('agent_exited');
        expect(otherFromOf(withPrompt(launchCaptures.cmdHolding))).toBe('agent_running');
      });

      it('does not take an agent\'s own line about a folder for the prompt', () => {
        const output = launchCaptures.cmdNoEchoHolding.replace('Something the agent printed', 'C:\\Users\\Public\\kcap> is the folder');
        expect(launchOutputDetailTags(output, 'other')).toMatchObject({ other_from: 'unknown', other_unknown_by: 'echo_cleared' });
      });
    });

    // PowerShell 7.7 and 5.1 under ConPTY, typed the line performSpawn types. Every
    // PowerShell launch of Sentry DESKTOP-4Z read `unknown` here, so a Codex that died
    // early and one the sweep retired while it still drew read the same.
    it.each([
      ['pwsh7PrintedAndExited', launchCaptures.pwsh7PrintedAndExited, 'agent_exited'],
      ['pwsh7AltScreenExited', launchCaptures.pwsh7AltScreenExited, 'agent_exited'],
      ['pwsh7LongLineAltScreenExited', launchCaptures.pwsh7LongLineAltScreenExited, 'agent_exited'],
      ['pwsh7Holding', launchCaptures.pwsh7Holding, 'agent_running'],
      ['pwsh7AltScreenHolding', launchCaptures.pwsh7AltScreenHolding, 'agent_running'],
      ['powershell51PrintedAndExited', launchCaptures.powershell51PrintedAndExited, 'agent_exited'],
      ['powershell51AltScreenExited', launchCaptures.powershell51AltScreenExited, 'agent_exited'],
      ['powershell51Holding', launchCaptures.powershell51Holding, 'agent_running'],
      ['powershell51AltScreenHolding', launchCaptures.powershell51AltScreenHolding, 'agent_running'],
      // A line refused at parse time runs nothing, Clear-Host included.
      ['pwsh7ParseRefused', launchCaptures.pwsh7ParseRefused, 'shell'],
      ['powershell51ParseRefused', launchCaptures.powershell51ParseRefused, 'shell'],
      // pwsh 7.5.4 on Linux, whose prompt has no ConPTY redraw in front of the line.
      ['linuxPwshPrintedAndExited', launchCaptures.linuxPwshPrintedAndExited, 'agent_exited'],
      ['linuxPwshHolding', launchCaptures.linuxPwshHolding, 'agent_running'],
    ])('says who wrote %s on PowerShell, and sends none of its text', async (_name, output, expected) => {
      const tags = await sentTags(output);
      expect(tags).toMatchObject({ output_class: 'other', other_from: expected });
      const sent = JSON.stringify(tags);
      for (const text of ['Something the agent printed', 'Agent is waiting', 'Codex', 'invoices', 'kcap']) expect(sent).not.toContain(text);
    });

    // `shellAtBarePrompt` is the stricter read a host launch is judged on, so it must
    // hold for every real capture of a command that ended, and for no other.
    describe('shellAtBarePrompt on the captured launches', () => {
      const captures = Object.entries(launchCaptures).filter((entry): entry is [string, string] => typeof entry[1] === 'string');
      const isPowerShellCapture = (name: string): boolean => /^(?:pwsh7|powershell51|linuxPwsh)/.test(name);
      const isCmdCapture = (name: string): boolean => name.startsWith('cmd');

      it('is true for every POSIX capture whose agent exited and the shell drew its bare prompt back', () => {
        const exited = captures.filter(([name, output]) => !isPowerShellCapture(name) && !isCmdCapture(name) && otherFromOf(output) === 'agent_exited');
        expect(exited.length).toBeGreaterThan(0);
        expect(exited.map(([name, output]) => [name, shellAtBarePrompt(output)])).toEqual(exited.map(([name]) => [name, true]));
      });

      // A PowerShell launch's prompt is read for the report only. This answer judges a
      // host launch (`isHostPromptBack`), and nothing measured a PowerShell host.
      it.each([
        ['PowerShell', isPowerShellCapture],
        ['cmd', isCmdCapture],
      ])('is false for every %s capture, though its agent reads as exited', (_shell, isCapture) => {
        const shellCaptures = captures.filter(([name]) => isCapture(name));
        expect(shellCaptures.filter(([, output]) => otherFromOf(output) === 'agent_exited').length).toBeGreaterThan(0);
        expect(shellCaptures.map(([name, output]) => [name, shellAtBarePrompt(output)])).toEqual(shellCaptures.map(([name]) => [name, false]));
      });

      it('is false for every capture that does not read agent_exited', () => {
        const others = captures.filter(([, output]) => otherFromOf(output) !== 'agent_exited');
        expect(others.map(([name, output]) => [name, shellAtBarePrompt(output)])).toEqual(others.map(([name]) => [name, false]));
      });

      it('is false when the newest line only starts with the prompt, though the agent still reads as exited', () => {
        const withText = `${launchCaptures.bashCommandPrintedAndExited}whoami`;
        expect(otherFromOf(withText)).toBe('agent_exited');
        expect(shellAtBarePrompt(withText)).toBe(false);
      });
    });

    // What `otherFromOf` reads out of the captured launches, with one part swapped
    // for another shape. Every variant keeps the bytes of a real capture around the
    // part it changes, so only that part can move the answer.
    describe('otherFromOf on a captured launch with one part changed', () => {
      /** The text with its first `from` replaced. Fails when `from` is not there, so a variant cannot silently be the capture. */
      function swapped(text: string, from: string, to: string): string {
        expect(text).toContain(from);
        return text.replace(from, () => to);
      }

      const BASH_PROMPT = 'dev@fedora:~/project$ ';
      const BASH_REFUSAL = "bash: unexpected EOF while looking for matching `''";
      const AGENT_LINE = 'Something the agent printed';
      // The zsh captures (`wrappedZshRefusedLine`, `wrappedZshPrintedAndExited`) share the
      // prompt, the typed `clear; ` line and the handoff clear, and differ in the line after it.
      const ZSH_REFUSAL = "zsh: unmatched '";

      // `(eval):N: ` is the line launch-output-class.ts says zsh 5.9 prints for an error
      // inside the launcher's `eval`. No capture holds it, so the line is the one that
      // file documents and the bytes around it are the captured zsh launch.
      describe('the zsh (eval) diagnostic', () => {
        const withDiagnostic = swapped(launchCaptures.wrappedZshRefusedLine, ZSH_REFUSAL, "(eval):1: unmatched '");

        it('reads shell when the shell printed it ahead of its prompt', () => {
          expect(otherFromOf(withDiagnostic)).toBe('shell');
        });

        it('reads agent_exited for the same input with an agent line in its place', () => {
          expect(otherFromOf(swapped(withDiagnostic, "(eval):1: unmatched '", AGENT_LINE))).toBe('agent_exited');
        });
      });

      // The nushell line is its documented error framing (`Error: nu::<kind>`), not a
      // capture. fish's is its own wording for an unbalanced quote.
      it.each([
        ['nushell', 'Error: nu::parser::unclosed_delimiter'],
        ['fish', 'fish: Unexpected end of string, quotes are not balanced'],
      ])('reads %s\'s refusal ahead of the prompt as shell', (_shell, diagnostic) => {
        expect(otherFromOf(swapped(launchCaptures.bashShellRefusedLine, BASH_REFUSAL, diagnostic))).toBe('shell');
      });

      // An agent's own line can end in `sh:` without being a shell's: the shapes are anchored.
      it.each(['refresh: 3 files', 'push: rejected'])('reads agent_exited when the agent printed "%s" before the prompt came back', (agentLine) => {
        expect(otherFromOf(swapped(launchCaptures.bashCommandPrintedAndExited, AGENT_LINE, agentLine))).toBe('agent_exited');
      });

      describe('a typed line it cannot read a prompt from', () => {
        it('answers unknown when the typed line is echoed at column 0 with nothing before it', () => {
          const output = swapped(launchCaptures.bashCommandPrintedAndExited, BASH_PROMPT, '');
          expect(otherFromOf(output)).toBe('unknown');
        });

        it('answers unknown for a one-character prompt, which an agent\'s own lines can start with', () => {
          const output = launchCaptures.bashCommandPrintedAndExited.replaceAll(BASH_PROMPT, '$ ');
          expect(output).not.toBe(launchCaptures.bashCommandPrintedAndExited);
          expect(otherFromOf(output)).toBe('unknown');
        });
      });

      // A parse refusal runs nothing, so it leaves no handoff clear and the header alone
      // reads shell. Output that DID reach a handoff clear is the shell's own to judge: an
      // agent that prints a `ParserError:` line (a tool's log) must not be read as the shell.
      // A person loses a launch that read `unknown` being filed as a shell refusal.
      it('reads unknown, not shell, for a ParserError line when a handoff clear is there', () => {
        const noPrompt = swapped(launchCaptures.bashCommandPrintedAndExited, BASH_PROMPT, '');
        const withHeader = swapped(noPrompt, AGENT_LINE, 'ParserError:');
        expect(otherFromOf(noPrompt)).toBe('unknown');
        expect(otherFromOf(withHeader)).toBe('unknown');
      });

      // PowerShell's error position is `+` then spaces then tildes, ending the line. An
      // agent's own tildes or a `+ ` diff line must not read as the shell refusing the line.
      describe('lines that look like the PowerShell error position', () => {
        const NEWEST_LINE = '\r\nPS C:\\Users\\Public\\kcap> ';

        function withPrintedAfterAgentLine(printed: string): string {
          return swapped(launchCaptures.pwsh7PrintedAndExited, `${AGENT_LINE}${NEWEST_LINE}`, `${AGENT_LINE}\r\n${printed}${NEWEST_LINE}`);
        }

        it('reads shell for the exact shape, so the splice below lands where the shape is read', () => {
          expect(otherFromOf(withPrintedAfterAgentLine('+             ~~~~~~~~~.'))).toBe('shell');
        });

        it.each(['~~~~~~', '+ ~~~ text'])('reads agent_exited when the agent printed "%s"', (lookalike) => {
          expect(otherFromOf(launchCaptures.pwsh7PrintedAndExited)).toBe('agent_exited');
          expect(otherFromOf(withPrintedAfterAgentLine(lookalike))).toBe('agent_exited');
        });
      });

      // A task prompt can hold `clear; ` (the POSIX prelude) inside a PowerShell typed
      // line. The row is still PowerShell's, so the prompt is read the PowerShell way.
      // Without it the prompt reads as the text before `clear; ` and a launch that ended
      // reads agent_running, or a refusal reads agent_exited.
      it.each([
        ['pwsh7PrintedAndExited', launchCaptures.pwsh7PrintedAndExited, 'agent_exited'],
        ['pwsh7NotAProgram', launchCaptures.pwsh7NotAProgram, 'shell'],
      ])('reads %s the same when its task text holds `clear; `', (_name, capture, expected) => {
        // PSReadLine puts an SGR escape between `Clear-Host` and `; `, so the plain
        // text `Clear-Host; ` never sits in the raw bytes. Splice after the `; `.
        const afterClearHost = '\x1b[37m; & ';
        expect(capture).toContain(afterClearHost);
        const withClearInText = capture.replaceAll(afterClearHost, '\x1b[37m; clear; & ');
        expect(withClearInText).not.toBe(capture);
        expect(otherFromOf(capture)).toBe(expected);
        expect(otherFromOf(withClearInText)).toBe(expected);
      });

      // readline wraps a long echo with a bare carriage return. A task prompt typed
      // on the line can hold `clear; ` on a continuation row, which is not the prompt.
      it('keeps the prompt row when a wrapped continuation row holds `clear; ` too', () => {
        const output = [
          "\x1b[?2004hbash-5.2$ clear; '/tmp/kcap/agent' --append-system-prompt 'be careful and",
          "\rplease run clear; then retry the whole thing'\r\n\x1b[?2004l\r\x1b[H\x1b[2J\x1b[3J",
          `${AGENT_LINE}\r\n\x1b[?2004hbash-5.2$ `,
        ].join('');
        expect(otherFromOf(output)).toBe('agent_exited');
      });

      // zsh echoes the first typed keys and steps back over them: `cl\b\b` is two keys and two steps.
      it('removes a run of zsh steps back ahead of the typed line, so the prompt reads right', () => {
        const output = swapped(launchCaptures.wrappedZshPrintedAndExited, 'c\bclear; ', 'cl\b\bclear; ');
        expect(otherFromOf(output)).toBe('agent_exited');
      });

      // Only the tail after the clear is read: a long session's ring holds far more
      // repaint than that, and an old line in it is not what the launch ended on.
      describe('output past the tail bound after the handoff clear', () => {
        const filler = Array.from({ length: Math.ceil((FINAL_OUTPUT_TAIL_CHARACTERS + 5_000) / 16) }, (_unused, index) => `repaint ${String(index).padStart(6, '0')}\r\n`).join('');

        it('still reads a refused line as shell', () => {
          const output = swapped(launchCaptures.bashShellRefusedLine, BASH_REFUSAL, `${filler}${BASH_REFUSAL}`);
          expect(output.length).toBeGreaterThan(launchCaptures.bashShellRefusedLine.length + FINAL_OUTPUT_TAIL_CHARACTERS);
          expect(otherFromOf(output)).toBe('shell');
        });

        it('still reads a command that printed and exited as agent_exited', () => {
          const output = swapped(launchCaptures.bashCommandPrintedAndExited, AGENT_LINE, `${filler}${AGENT_LINE}`);
          expect(otherFromOf(output)).toBe('agent_exited');
        });

        it('does not read a shell line from before the tail as what the launch ended on', () => {
          const output = swapped(launchCaptures.bashCommandPrintedAndExited, AGENT_LINE, `bash: an old line\r\n${filler}${AGENT_LINE}`);
          expect(otherFromOf(output)).toBe('agent_exited');
        });
      });
    });

    // The line a folder account types (Sentry DESKTOP-2J): its CLAUDE_CONFIG_DIR export
    // follows the clear, and readline wraps the echo with a bare carriage return.
    it('takes the prompt from before the clear on a line that exports the account', () => {
      const output = launchCaptures.bashBypassWarningExitedWithAccountExport;
      expect(otherFromOf(output)).toBe('agent_exited');
      expect(classifyLaunchOutput(output, new ClaudeAdapter())).toBe('startup_screen');
    });

    it('names the screen a Claude launch stopped at, with the mode and account kind it ran on', async () => {
      reportSessionLaunchFailure({
        session: session({ agentParser: new ClaudeAdapter(), permissionMode: 'bypassPermissions', accountKind: 'folder' }),
        stage: 'abandoned',
        readOutput: async () => launchCaptures.bashBypassWarningWaiting,
      });
      await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
      const [, tags, , fingerprint] = reportHandledError.mock.calls[0];
      expect(tags).toMatchObject({
        cause: 'startup_screen',
        output_class: 'startup_screen',
        startup_screen: 'bypass_warning',
        permission_mode: 'bypassPermissions',
        account_kind: 'folder',
      });
      expect(tags).not.toHaveProperty('other_from');
      expect(fingerprint).toEqual(['agent-launch', 'abandoned', 'startup_screen']);
    });

    // Both tags are checked against their known words, so a stored value outside them
    // is a word of its own and its text never leaves.
    describe('the permission mode and account kind tags', () => {
      async function launchTags(overrides: Partial<ManagedSession>): Promise<Record<string, string>> {
        reportSessionLaunchFailure({ session: session(overrides), stage: 'never_started', readOutput: async () => OUTPUT });
        await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
        return reportHandledError.mock.calls[0][1];
      }

      it('sends other for a permission mode outside the known ones, and not its text', async () => {
        const tags = await launchTags({ permissionMode: 'rm-rf-everything' as unknown as ManagedSession['permissionMode'] });
        expect(tags.permission_mode).toBe('other');
        expect(JSON.stringify(tags)).not.toContain('rm-rf-everything');
      });

      it('sends other for an account kind outside the known ones, and not its text', async () => {
        const tags = await launchTags({ accountKind: 'acme-private-kind' as unknown as ManagedSession['accountKind'] });
        expect(tags.account_kind).toBe('other');
        expect(JSON.stringify(tags)).not.toContain('acme-private-kind');
      });

      it('sends a known value as itself', async () => {
        const tags = await launchTags({ permissionMode: 'acceptEdits', accountKind: 'folder' });
        expect(tags).toMatchObject({ permission_mode: 'acceptEdits', account_kind: 'folder' });
      });

      it('sends none for an absent value', async () => {
        const tags = await launchTags({});
        expect(tags).toMatchObject({ permission_mode: 'none', account_kind: 'none' });
      });
    });

    it('does not judge a launch on a startup screen, which a person watching can still answer', () => {
      expect(isIdentifiedFailureClass('startup_screen')).toBe(false);
      expect(classifyLaunchOutput(launchCaptures.bashBypassWarningWaiting, new ClaudeAdapter())).toBe('startup_screen');
    });

    it('sits beside agent_process when the sweep asked for it', async () => {
      reportSessionLaunchFailure({
        session: session(),
        stage: 'never_started',
        readOutput: async () => POWERSHELL_PARSER_ERROR,
        agentProcess: Promise.resolve('absent'),
      });
      await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ other_from: 'shell', agent_process: 'absent' });
    });
  });

  it('posts the read before it returns, ahead of the kill a caller does next', () => {
    const readOutput = vi.fn(async () => OUTPUT);
    reportSessionLaunchFailure({ session: session(), stage: 'never_started', readOutput });
    expect(readOutput).toHaveBeenCalledTimes(1);
  });

  it('takes the tags now, so a later change to the session does not reach the event', async () => {
    const target = session({ shell: '/bin/zsh' });
    reportSessionLaunchFailure({ session: target, stage: 'never_started', readOutput: async () => '' });
    target.shell = '/bin/bash';
    await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
    expect(reportHandledError.mock.calls[0][1].shell).toBe('zsh');
  });

  it('reports a session once', async () => {
    const target = session();
    reportSessionLaunchFailure({ session: target, stage: 'never_started', readOutput: null });
    reportSessionLaunchFailure({ session: target, stage: 'shell_exit', readOutput: null });
    expect(reportHandledError).toHaveBeenCalledTimes(1);
    expect(target.launchFailureNoted).toBe(true);
  });

  it('says when the ring was gone, and keeps that out of the issue', () => {
    reportSessionLaunchFailure({ session: session(), stage: 'abandoned', readOutput: null });
    const [, eventTags, , fingerprint] = reportHandledError.mock.calls[0];
    expect(eventTags.output_class).toBe('not_read');
    expect(fingerprint).toEqual(['agent-launch', 'abandoned', 'unknown']);
  });

  it('says when the read failed', async () => {
    reportSessionLaunchFailure({ session: session(), stage: 'never_started', readOutput: async () => { throw new Error('host gone'); } });
    await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
    expect(reportHandledError.mock.calls[0][1].output_class).toBe('unreadable');
  });

  it('sends nothing once the quit has started, since nothing would land', async () => {
    const reading = Promise.resolve(OUTPUT);
    reportSessionLaunchFailure({ session: session(), stage: 'never_started', readOutput: () => reading });
    shuttingDown.value = true;
    await reading;
    await Promise.resolve();
    expect(reportHandledError).not.toHaveBeenCalled();
  });

  it('asks for a shell failure before it speaks for an adapter that reports no start', async () => {
    const silent = session({ reportsAgentStart: false });
    reportSessionLaunchFailure({ session: silent, stage: 'never_started', readOutput: async () => 'Goodbye\r\n$ ', onlyWhenIdentified: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reportHandledError).not.toHaveBeenCalled();

    const failed = session({ reportsAgentStart: false });
    reportSessionLaunchFailure({ session: failed, stage: 'never_started', readOutput: async () => OUTPUT, onlyWhenIdentified: true });
    await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
  });

  it('adds what the caller knows', () => {
    reportSessionLaunchFailure({
      session: session(),
      stage: 'shell_exit',
      readOutput: null,
      extraTags: { exit_code: '1', exit_signal: 'none' },
    });
    expect(reportHandledError.mock.calls[0][1]).toMatchObject({ exit_code: '1', exit_signal: 'none' });
  });
});

describe('reportLaunchRecovered', () => {
  it('sends one event, so a recovered failure still shows', () => {
    const target = session({ startPath: 'retry' });
    reportLaunchRecovered(target);
    reportLaunchRecovered(target);

    expect(reportHandledError).toHaveBeenCalledTimes(1);
    const [error, eventTags] = reportHandledError.mock.calls[0];
    expect((error as Error).name).toBe('AgentLaunchRecoveredError');
    expect(eventTags).toMatchObject({ retry: 'recovered', attempt: '2' });
    // The retry started the agent: the user saw a working start, so it sends as a warning.
    expect(reportHandledError.mock.calls[0][4]).toBe('warning');
  });

  it('says when the shell ran the retry\'s own typed line', () => {
    const startedAtMs = Date.now() - 90_000;
    reportLaunchRecovered(session({ startPath: 'retry', startedAt: new Date(startedAtMs).toISOString(), agentOutputAt: startedAtMs + 72_000 }));

    expect(reportHandledError.mock.calls[0][1]).toMatchObject({ retry: 'recovered', typed_line_s: '60-300' });
  });
});

describe('typed_line_s on a launch report (DESKTOP-2E on 0.74.0)', () => {
  const startedAtMs = Date.now() - 200_000;
  const startedAt = new Date(startedAtMs).toISOString();

  it.each([
    { label: 'ran late', agentOutputAt: startedAtMs + 100_000, expected: '60-300' },
    { label: 'ran at once', agentOutputAt: startedAtMs + 3_000, expected: '1-5' },
    { label: 'never ran', agentOutputAt: undefined, expected: 'not_run' },
  ])('says a never_started launch whose line $label', ({ agentOutputAt, expected }) => {
    reportSessionLaunchFailure({ session: session({ startedAt, agentOutputAt }), stage: 'never_started', readOutput: null });

    expect(reportHandledError.mock.calls[0][1]).toMatchObject({ stage: 'never_started', typed_line_s: expected });
  });

  // The bound moved to four minutes for a line that never ran (#1424), and `session_age_s` reads
  // every launch from one minute to five as one value.
  it.each([
    { waitedMs: 100_000, expected: 'under_120' },
    { waitedMs: 124_000, expected: '120_150' },
    { waitedMs: 170_000, expected: '150_180' },
    { waitedMs: 200_000, expected: '180_240' },
    { waitedMs: 241_000, expected: 'over_240' },
  ])('says a launch judged after $waitedMs ms waited $expected', ({ waitedMs, expected }) => {
    reportSessionLaunchFailure({
      session: session({ startedAt: new Date(Date.now() - waitedMs).toISOString() }), stage: 'never_started', readOutput: null,
    });

    expect(reportHandledError.mock.calls[0][1]).toMatchObject({ start_wait_s: expected });
  });

  it('sends none of the line the terminal echoed', async () => {
    const typedLineEcho = 'Clear-Host; claude "the private prompt of a task"';
    reportSessionLaunchFailure({
      session: session({ startedAt, typedLineEcho }), stage: 'never_started', readOutput: async () => `PS C:\\Users\\dev> ${typedLineEcho}`,
    });
    await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));

    expect(reportHandledError.mock.calls[0][1]).toMatchObject({ newest_line: 'typed_line' });
    expect(JSON.stringify(reportHandledError.mock.calls[0])).not.toContain('private prompt');
  });
});

describe('reportPtyPortFailure', () => {
  it('opens its own issue under its own error name, with no session to describe', () => {
    reportPtyPortFailure();

    expect(reportHandledError).toHaveBeenCalledTimes(1);
    const [error, eventTags, , fingerprint] = reportHandledError.mock.calls[0];
    expect((error as Error).name).toBe('PtyPortDeliveryError');
    expect(eventTags).toMatchObject({ source: 'agent_launch', stage: 'pty_port', cause: 'not_delivered' });
    expect(fingerprint).toEqual(['agent-launch', 'pty_port', 'not_delivered']);
  });

  it('reports once per run, so a window that keeps asking cannot fill the quota', () => {
    reportPtyPortFailure();
    reportPtyPortFailure();
    expect(reportHandledError).toHaveBeenCalledTimes(1);
  });
});

describe('the session id capture reports', () => {
  const never = { kind: 'never', settledBy: 'removed', settledAt: STARTED_AT_MS + 90_000, filesystemScan: 'empty' } as const;
  const atCeiling = { kind: 'never', settledBy: 'ceiling', settledAt: STARTED_AT_MS + 300_000, filesystemScan: 'empty' } as const;
  const late ={ kind: 'late', capturedAfterMs: 42_000, capturedAt: STARTED_AT_MS + 42_000, capturedBy: 'scrollback', filesystemScan: 'pending' } as const;

  /** A session past the capture window, then its outcome, and what was sent. */
  async function settle(
    sessionOverrides: Partial<ManagedSession>,
    outcome: Parameters<typeof reportSessionIdCaptureOutcome>[1],
    storeCheck: (() => Promise<SessionIdStoreEvidence>) | null = null,
    options: Parameters<typeof noteSessionIdCaptureWindowPassed>[4] = {},
  ): Promise<void> {
    const pastWindow = session({ resuming: false, ...sessionOverrides });
    noteSessionIdCaptureWindowPassed(pastWindow, storeCheck, null, null, options);
    reportSessionIdCaptureOutcome(pastWindow.id, outcome, 'running');
    await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalled());
  }

  /** `settle` for a prompt that was given and never seen: the report waits 2 s for it, stepped here. */
  async function settleUnseenPrompt(
    sessionOverrides: Partial<ManagedSession>,
    outcome: Parameters<typeof reportSessionIdCaptureOutcome>[1],
  ): Promise<void> {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const pastWindow = session({ resuming: false, ...sessionOverrides });
      noteSessionIdCaptureWindowPassed(pastWindow, null);
      reportSessionIdCaptureOutcome(pastWindow.id, outcome, 'running');
      await vi.advanceTimersByTimeAsync(2_000);
    } finally {
      vi.useRealTimers();
    }
  }

  /** Past every microtask the report's store-check chain takes, so a report that was going to fire has. */
  async function flushReportChain(): Promise<void> {
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  it('sends a never-captured session under a fixed message, grouped per agent, with fixed facts', async () => {
    await settle(
      {
        agentName: 'codex',
        agentCliVersion: '0.163.0 (Codex CLI)',
        openingPrompt: 'typed',
        sessionIdCreation: 'not_asked',
        agentHookObservedAt: STARTED_AT_MS + 2_000,
        agentHookLineAt: STARTED_AT_MS + 2_000,
        promptObservedAt: STARTED_AT_MS + 2_500,
        firstOutputAt: STARTED_AT_MS + 900,
      },
      never,
      async () => 'present',
    );

    const [error, eventTags, contexts, fingerprint] = reportHandledError.mock.calls[0];
    expect((error as Error).name).toBe('AgentSessionIdNotCapturedError');
    expect((error as Error).message).toBe('Agent session id not captured (codex)');
    expect(eventTags).toEqual({
      source: 'agent_session_id',
      agent: 'codex',
      agent_cli_version: '0.163.0',
      start_path: 'board',
      shell: 'zsh',
      opening_prompt: 'typed',
      create_chat: 'not_asked',
      prompt_seen: 'yes',
      hook_seen: 'yes',
      agent_started: 'no',
      first_output: 'yes',
      settled_by: 'removed',
      session_status: 'running',
      agent_ran_for_s: 'not_run',
      agent_life_s: 'not_run',
      status_working: 'unknown',
      screen_before_exit: 'unknown',
      agent_ran_by: 'not_run',
      typed_line_s: 'not_run',
      user_input: 'no',
      system_submit: 'no',
      fs_scan: 'empty',
      id_store: 'present',
      login: 'unknown',
      node_on_path: 'yes',
      hook_load: 'unknown',
      // No reader was given, so the window had nothing to read.
      output_class: 'not_read',
      output_read: 'window',
      // No spawn mark was taken, so the pty host's scheduling is not known.
      host_gap: 'unknown',
    });
    expect(contexts).toEqual({});
    expect(fingerprint).toEqual(['agent-session-id-not-captured', 'codex']);
    // A later resume cannot find this conversation, so it stays an error.
    expect(reportHandledError.mock.calls[0][4]).toBe('error');
  });

  // Sentry DESKTOP-3A came back from OpenCode 2 on macOS with hook_seen=no, which
  // reads the same whether the plugin never loaded or loaded and heard nothing.
  // The agent's own check of its hook layer says which.
  describe('the hook load evidence', () => {
    async function settleWithHookLoad(
      hookLoadCheck: (() => Promise<SessionIdHookLoadEvidence>) | null,
      overrides: Partial<ManagedSession> = {},
    ): Promise<void> {
      const pastWindow = session({ agentName: 'opencode', resuming: false, ...overrides });
      noteSessionIdCaptureWindowPassed(pastWindow, null, null, hookLoadCheck);
      reportSessionIdCaptureOutcome(pastWindow.id, never, null);
      await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalled());
    }

    it.each<SessionIdHookLoadEvidence>(['events', 'setup', 'none', 'replaced'])('sends the check\'s answer %s as hook_load', async (answer) => {
      await settleWithHookLoad(async () => answer);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ agent: 'opencode', hook_load: answer });
    });

    it('asks at the outcome, so a hook layer that loaded after the window counts', async () => {
      let loaded = false;
      const pastWindow = session({ agentName: 'opencode', resuming: false });
      noteSessionIdCaptureWindowPassed(pastWindow, null, null, async () => (loaded ? 'events' : 'none'));
      loaded = true;
      reportSessionIdCaptureOutcome(pastWindow.id, never, null);
      await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalled());
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ hook_load: 'events' });
    });

    it.each<[string, (() => Promise<SessionIdHookLoadEvidence>) | null]>([
      ['has no check', null],
      ['throws', async () => { throw new Error('EACCES C:\\Users\\dev\\project\\.kangentic\\sessions\\a\\opencode-plugin.json'); }],
      ['answers something else', async () => 'C:\\Users\\dev\\project' as SessionIdHookLoadEvidence],
    ])('reads unknown when the check %s, with nothing of it in the tags', async (_label, check) => {
      await settleWithHookLoad(check);
      const eventTags = reportHandledError.mock.calls[0][1];
      expect(eventTags).toMatchObject({ hook_load: 'unknown' });
      expect(JSON.stringify(eventTags)).not.toContain('Users');
    });

    it('stops waiting on a check that hangs', async () => {
      vi.useFakeTimers();
      try {
        noteSessionIdCaptureWindowPassed(session({ agentName: 'opencode', resuming: false }), null, null, () => new Promise(() => undefined));
        reportSessionIdCaptureOutcome('session-1-long-id', never, null);
        await vi.advanceTimersByTimeAsync(1_999);
        expect(reportHandledError).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ hook_load: 'unknown' });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // Sentry DESKTOP-4C on 0.69.0: a Codex under zsh on a Mac in the background,
  // where the shell ran the typed line 30 to 60 s in and the hook gave the id one
  // to five minutes in. The same Mac's pty host wrote `process not scheduled` lines
  // of 4 to 15 s: the OS was not running it, which is no capture defect.
  describe('a pty host the OS did not run inside the capture window', () => {
    let hostGapNow: HostSchedulingGap = 'no';
    const hostTail = {};
    const lateByHook = {
      kind: 'late', capturedAfterMs: 120_000, capturedAt: STARTED_AT_MS + 120_000, capturedBy: 'hook', filesystemScan: 'none',
    } as const;
    const hiddenMacCodex: Partial<ManagedSession> = {
      agentName: 'codex',
      agentCliVersion: '0.172.0',
      resuming: false,
      openingPrompt: 'command_line',
      promptObservedAt: STARTED_AT_MS + 46_000,
      // The typed line ran 45 s in, so an id at 120 s is late by that output and by its prompt too.
      agentOutputAt: STARTED_AT_MS + 45_000,
      agentRanAt: STARTED_AT_MS + 45_000,
      agentRanBy: 'synthetic_event',
    };

    beforeEach(() => {
      hostGapNow = 'no';
      vi.mocked(trackEvent).mockClear();
      setHostSchedulingGapSource({ mark: () => ({ tail: hostTail, seen: 0 }), since: () => hostGapNow });
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
      setHostSchedulingGapSource(null);
    });

    /** Spawn, past the window, then the outcome, with the host's scheduling read through the fake source. */
    function settleFromSpawn(overrides: Partial<ManagedSession>, outcome: Parameters<typeof reportSessionIdCaptureOutcome>[1]): void {
      const spawned = session({ ...hiddenMacCodex, ...overrides });
      noteSessionIdCaptureWindowOpened(spawned);
      noteSessionIdCaptureWindowPassed(spawned, null);
      reportSessionIdCaptureOutcome(spawned.id, outcome, 'running');
    }

    const countedLateIds = (): unknown[][] => vi.mocked(trackEvent).mock.calls.filter(
      ([name, properties]) => name === 'app_error' && (properties as Record<string, unknown>).reason === 'late_id_host_not_scheduled',
    );

    /** Settle a late id with a gap, the settle run out, for a session of this id. */
    async function countLateIdWithGap(id: string): Promise<void> {
      hostGapNow = 'yes';
      settleFromSpawn({ id }, lateByHook);
      await vi.advanceTimersByTimeAsync(HOST_STDERR_SETTLE_MS);
    }

    it('counts a late id whose window held a gap and sends nothing', async () => {
      // The fake mark { tail: hostTail, seen: 0 } stands in for a host stderr tail and its line count.
      hostGapNow = 'yes';
      settleFromSpawn({}, lateByHook);
      await vi.advanceTimersByTimeAsync(HOST_STDERR_SETTLE_MS);

      expect(reportHandledError).not.toHaveBeenCalled();
      expect(trackEvent).toHaveBeenCalledWith('app_error', {
        source: 'agent_session_id',
        message: 'An agent session id came late while the OS did not run the pty host',
        reason: 'late_id_host_not_scheduled',
        agent: 'codex',
        platform: process.platform,
      });
      expect(vi.mocked(console.warn).mock.calls.map((call) => String(call[0]))).toContainEqual(
        expect.stringContaining('the OS did not run the pty host in its window'),
      );
    });

    it('counts once per agent per run: a second late id with a gap is logged, not counted', async () => {
      await countLateIdWithGap('session-1-long-id');
      vi.mocked(console.warn).mockClear();
      await countLateIdWithGap('session-2-long-id');

      expect(countedLateIds()).toHaveLength(1);
      expect(reportHandledError).not.toHaveBeenCalled();
      expect(vi.mocked(console.warn).mock.calls.map((call) => String(call[0]))).toContainEqual(
        expect.stringContaining('the OS did not run the pty host in its window'),
      );
    });

    it('spends no late report on a counted id: a later late id with no gap still reports', async () => {
      await countLateIdWithGap('session-1-long-id');
      await countLateIdWithGap('session-2-long-id');

      hostGapNow = 'no';
      settleFromSpawn({ id: 'session-3-long-id' }, lateByHook);
      await vi.advanceTimersByTimeAsync(HOST_STDERR_SETTLE_MS);
      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(reportHandledError.mock.calls[0][0].name).toBe('AgentSessionIdCapturedLateError');
    });

    it('reports a remote session\'s late id with host_gap unknown, whatever the local host did', async () => {
      hostGapNow = 'yes';
      settleFromSpawn({ hostId: 'host-1' }, lateByHook);
      await vi.advanceTimersByTimeAsync(HOST_STDERR_SETTLE_MS);

      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ host_gap: 'unknown' });
      expect(countedLateIds()).toHaveLength(0);
    });

    it('reports host_gap unknown at once for a mark taken with no host stderr, never asking since', async () => {
      const since = vi.fn((): HostSchedulingGap => 'yes');
      setHostSchedulingGapSource({ mark: () => ({ tail: null, seen: 0 }), since });
      settleFromSpawn({}, lateByHook);
      // No timer advance beyond flushing microtasks: nothing waits on the settle.
      await vi.advanceTimersByTimeAsync(0);

      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ host_gap: 'unknown' });
      expect(since).not.toHaveBeenCalled();
    });

    it('counts a gap already held at the outcome without waiting out the settle', async () => {
      hostGapNow = 'yes';
      settleFromSpawn({}, lateByHook);
      await vi.advanceTimersByTimeAsync(0);

      expect(countedLateIds()).toHaveLength(1);
      expect(reportHandledError).not.toHaveBeenCalled();
    });

    it('reports host_gap unknown when the host restarted, after the settle', async () => {
      hostGapNow = 'unknown';
      settleFromSpawn({}, lateByHook);
      await vi.advanceTimersByTimeAsync(HOST_STDERR_SETTLE_MS - 1);
      expect(reportHandledError).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ host_gap: 'unknown' });
      expect(countedLateIds()).toHaveLength(0);
    });

    it('counts again after resetLaunchReports clears the once-per-run latch', async () => {
      await countLateIdWithGap('session-1-long-id');
      resetLaunchReports();
      await countLateIdWithGap('session-2-long-id');

      expect(countedLateIds()).toHaveLength(2);
    });

    it('reports one late id per agent: a gap late id after a no-gap one reported sends nothing more', async () => {
      settleFromSpawn({}, lateByHook);
      await vi.advanceTimersByTimeAsync(HOST_STDERR_SETTLE_MS);
      expect(reportHandledError).toHaveBeenCalledTimes(1);

      // The outcome drops at once for an agent whose late report is spent, before any gap is read or counted.
      await countLateIdWithGap('session-2-long-id');
      expect(countedLateIds()).toHaveLength(0);
      expect(reportHandledError).toHaveBeenCalledTimes(1);
    });

    it('sends and counts nothing for an outcome still settling when shutdown starts', async () => {
      // 'no' at the outcome, so the settle waits; the line lands inside it and would be counted.
      settleFromSpawn({}, lateByHook);
      await vi.advanceTimersByTimeAsync(HOST_STDERR_SETTLE_MS - 1);
      hostGapNow = 'yes';
      shuttingDown.value = true;
      await vi.advanceTimersByTimeAsync(1);

      expect(reportHandledError).not.toHaveBeenCalled();
      expect(countedLateIds()).toHaveLength(0);
    });

    it('reports the same late id with host_gap no when the host ran throughout', async () => {
      settleFromSpawn({}, lateByHook);
      await vi.advanceTimersByTimeAsync(HOST_STDERR_SETTLE_MS - 1);
      // The settle has not run out, so nothing is decided yet.
      expect(reportHandledError).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(reportHandledError.mock.calls[0][0].name).toBe('AgentSessionIdCapturedLateError');
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({
        source: 'agent_session_id',
        agent: 'codex',
        captured_by: 'hook',
        agent_ran_by: 'synthetic_event',
        host_gap: 'no',
      });
      expect(countedLateIds()).toHaveLength(0);
    });

    // The host writes its line only once it runs again, so a gap that ended as the
    // id arrived lands just after the outcome.
    it('counts a gap whose line lands within the settle after the outcome', async () => {
      settleFromSpawn({}, lateByHook);
      await vi.advanceTimersByTimeAsync(HOST_STDERR_SETTLE_MS / 2);
      hostGapNow = 'yes';
      await vi.advanceTimersByTimeAsync(HOST_STDERR_SETTLE_MS / 2);

      expect(reportHandledError).not.toHaveBeenCalled();
      expect(countedLateIds()).toHaveLength(1);
    });

    // A gap delays an id; it does not lose one. The hook's line is read once the
    // host runs again, so a missing id still reports, and says the host had a gap.
    it('still reports a never-captured id whose window held a gap, with host_gap yes', async () => {
      hostGapNow = 'yes';
      settleFromSpawn({}, never);
      await vi.advanceTimersByTimeAsync(HOST_STDERR_SETTLE_MS);

      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(reportHandledError.mock.calls[0][0].name).toBe('AgentSessionIdNotCapturedError');
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ host_gap: 'yes' });
      expect(countedLateIds()).toHaveLength(0);
    });
  });

  // A signed-out Codex opens on its sign-in screen. It draws a frame, so the
  // agent reads as having run, and it never makes a conversation, so no id comes.
  // Measured on Codex 0.163.0, and the shape of Sentry DESKTOP-36's recurrence:
  // the user's setup, which no capture path could fix.
  describe('a session whose CLI holds no login', () => {
    const signedOut = async (): Promise<SessionIdLoginEvidence> => 'signed_out';

    /** A session past the window with both checks, then its outcome. Resolves once the report chain has run. */
    async function settleWithLogin(
      overrides: Partial<ManagedSession>,
      outcome: Parameters<typeof reportSessionIdCaptureOutcome>[1],
      store: SessionIdStoreEvidence,
      loginCheck: (() => Promise<SessionIdLoginEvidence>) | null,
    ): Promise<void> {
      const pastWindow = session({ agentName: 'codex', resuming: false, ...overrides });
      noteSessionIdCaptureWindowPassed(pastWindow, async () => store, loginCheck);
      reportSessionIdCaptureOutcome(pastWindow.id, outcome, 'exited');
      await flushReportChain();
    }

    it('sends nothing when it also wrote no store and took no prompt, and keeps the agent\'s one report', async () => {
      await settleWithLogin({ agentRanAt: STARTED_AT_MS + 2_700, exitedAt: STARTED_AT_MS + 180_000 }, atCeiling, 'absent', signedOut);
      expect(reportHandledError).not.toHaveBeenCalled();
      // The local log is the only trace of the drop, so it says a session ID never came.
      expect(vi.mocked(console.warn).mock.calls.map((call) => String(call[0]))).toEqual([
        expect.stringContaining('gave no session ID for session'),
      ]);

      // Not spent on it: a signed-in session of the same agent that misses its id still reports.
      await settleWithLogin({ id: 'session-2-long-id' }, atCeiling, 'absent', async () => 'signed_in');
      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ login: 'signed_in', id_store: 'absent' });
    });

    it('sends nothing for the late id of a session that was signed out at the window', async () => {
      await settleWithLogin({}, late, 'absent', signedOut);
      expect(reportHandledError).not.toHaveBeenCalled();
      // The id did arrive, so the local log must not say none was given (task #1182).
      const warnings = vi.mocked(console.warn).mock.calls.map((call) => String(call[0]));
      expect(warnings).toEqual([expect.stringContaining('gave its session ID late for session')]);
      expect(warnings[0]).not.toContain('gave no session ID');
    });

    // Sentry DESKTOP-4C on 0.62.0: Codex sat on its sign-in screen with its prompt
    // on the command line, and the id came by the hook minutes later, once someone
    // signed in. Codex's store reads `present` whenever any rollout of today or
    // yesterday exists, so an earlier run that day said nothing about this session.
    it('sends nothing for a late id whose CLI was signed out at the window, whatever the store says', async () => {
      const signInThenPrompt = {
        kind: 'late', capturedAfterMs: 90_000, capturedAt: STARTED_AT_MS + 90_000, capturedBy: 'hook', filesystemScan: 'pending',
      } as const;
      // Neither prompt is ever seen, so each outcome waits its 2 s for one.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        await settleWithLogin({ openingPrompt: 'command_line' }, signInThenPrompt, 'present', signedOut);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(reportHandledError).not.toHaveBeenCalled();

        await settleWithLogin({ id: 'session-2-long-id', openingPrompt: 'command_line' }, signInThenPrompt, 'present', async () => 'signed_in');
        await vi.advanceTimersByTimeAsync(2_000);
        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ login: 'signed_in', id_store: 'present', captured_by: 'hook' });
      } finally {
        vi.useRealTimers();
      }
    });

    // A CLI that took a prompt is working, whatever its login check answered, so
    // its late id is a real delay. The opening prompt came on the command line,
    // so the capture is not on time by its first prompt (`capturedOnTime`), and
    // the report can only be skipped by the signed-out reading this pins.
    it('still reports a late id of a signed-out CLI that took a prompt', async () => {
      const lateAfterPrompt = {
        kind: 'late', capturedAfterMs: 90_000, capturedAt: STARTED_AT_MS + 90_000, capturedBy: 'hook', filesystemScan: 'pending',
      } as const;
      await settleWithLogin(
        { openingPrompt: 'command_line', promptObservedAt: STARTED_AT_MS + 60_000 },
        lateAfterPrompt,
        'present',
        signedOut,
      );
      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ login: 'signed_out', id_store: 'present', captured_by: 'hook' });
    });

    // A CLI can answer "not logged in" and still work, on a key in its
    // environment or a model provider of its own. That one takes prompts and
    // writes its store, so its miss is a miss.
    it.each<[string, Partial<ManagedSession>, SessionIdStoreEvidence]>([
      ['took a prompt', { promptObservedAt: STARTED_AT_MS + 4_000 }, 'absent'],
      ['wrote its store', {}, 'present'],
    ])('still reports a signed-out CLI that %s, and says what the CLI answered', async (_label, overrides, store) => {
      await settleWithLogin(overrides, atCeiling, store, signedOut);
      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ login: 'signed_out', id_store: store });
    });

    it.each<[string, (() => Promise<SessionIdLoginEvidence>) | null]>([
      ['has no check', null],
      ['throws', async () => { throw new Error('spawn C:\\Users\\dev\\codex ENOENT'); }],
      ['answers something else', async () => 'C:\\Users\\dev\\.codex' as SessionIdLoginEvidence],
    ])('reads unknown, and reports, when the login check %s', async (_label, loginCheck) => {
      await settleWithLogin({}, atCeiling, 'absent', loginCheck);
      expect(reportHandledError).toHaveBeenCalledTimes(1);
      const eventTags = reportHandledError.mock.calls[0][1];
      expect(eventTags).toMatchObject({ login: 'unknown' });
      expect(JSON.stringify(eventTags)).not.toContain('Users');
    });

    it('stops waiting on a login check that hangs, and reports', async () => {
      vi.useFakeTimers();
      try {
        noteSessionIdCaptureWindowPassed(session({ agentName: 'codex', resuming: false }), null, () => new Promise(() => undefined));
        reportSessionIdCaptureOutcome('session-1-long-id', atCeiling, 'running');
        await vi.advanceTimersByTimeAsync(24_999);
        expect(reportHandledError).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ login: 'unknown' });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('sends a late capture as an issue of its own, with how late', async () => {
    await settle({ agentName: 'opencode' }, late);

    const [error, eventTags, , fingerprint] = reportHandledError.mock.calls[0];
    expect((error as Error).name).toBe('AgentSessionIdCapturedLateError');
    expect(eventTags).toMatchObject({
      agent: 'opencode',
      captured_after_s: '30-60',
      fs_scan: 'pending',
      id_store: 'unknown',
      opening_prompt: 'unknown',
      create_chat: 'unknown',
      prompt_seen: 'no',
      after_prompt_s: 'none',
      captured_by: 'scrollback',
    });
    expect(eventTags).not.toHaveProperty('settled_by');
    expect(eventTags).not.toHaveProperty('agent_ran_for_s');
    expect(fingerprint).toEqual(['agent-session-id-captured-late', 'opencode']);
    // The id arrived and the session runs, so it sends as a warning, which emails no one.
    expect(reportHandledError.mock.calls[0][4]).toBe('warning');
  });

  // Sentry DESKTOP-4J: agy's id came minutes late with `hook_seen=yes`, and that
  // `yes` came from the PTY tracker's first-frame Prompt, which stamps the event
  // stream's `agentHookObservedAt` like any hook. So the report could not say
  // whether a single agy hook had fired, or which path finally gave the id.
  describe('a late capture says which path delivered it, and whether a real hook fired', () => {
    it.each(SESSION_ID_CAPTURE_SOURCES)('sends captured_by %s', async (capturedBy) => {
      // Output seen at 2 s, 40 s before the id: late by the output too, and an
      // id the output gave waits on no output still to come.
      await settle({ agentName: 'antigravity', agentOutputAt: STARTED_AT_MS + 2_000 }, { ...late, capturedBy });
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ captured_by: capturedBy });
    });

    it('sends unknown for a path it does not know, never the value', async () => {
      await settle({ agentName: 'antigravity' }, { ...late, capturedBy: 'C:\\Users\\dev\\x' as unknown as 'hook' });
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ captured_by: 'unknown' });
    });

    it('reads hook_seen no when only a stand-in reached the event stream', async () => {
      await settle(
        { agentName: 'antigravity', agentHookObservedAt: STARTED_AT_MS + 900, firstOutputAt: STARTED_AT_MS + 900 },
        late,
      );
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ hook_seen: 'no', first_output: 'yes', captured_by: 'scrollback' });
    });

    // Every command hook Kangentic installs starts the bridge as a bare `node`,
    // so with none on PATH no hook reaches Kangentic and the id comes only from
    // the output.
    it('says no node was found on PATH, with no path in the tag', async () => {
      nodeLookup.mockResolvedValue(null);
      await settle({ agentName: 'antigravity' }, late);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ node_on_path: 'no', hook_seen: 'no', captured_by: 'scrollback' });
    });

    // So this report and the launch reports agree, `login_shell` included (DESKTOP-76).
    it('answers from the spawn\'s stamp, without a lookup of its own', async () => {
      await settle({ agentName: 'antigravity', hooksRunNode: true, nodeOnPathAtSpawn: 'login_shell' }, late);
      expect(nodeLookup).not.toHaveBeenCalled();
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ node_on_path: 'login_shell' });
    });

    // A spawn that stamped `unknown` (its lookup was still running) leaves the answer to this report.
    it.each([
      ['a node on PATH', 'C:\\Users\\dev\\node\\node.exe', 'yes'],
      ['no node on PATH', null, 'no'],
    ] as const)('asks the live lookup when the spawn stamped unknown, and reads %s', async (_label, found, expected) => {
      nodeLookup.mockResolvedValue(found);
      await settle({ agentName: 'antigravity', hooksRunNode: true, nodeOnPathAtSpawn: 'unknown' }, late);
      expect(nodeLookup).toHaveBeenCalled();
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ node_on_path: expected });
    });

    it('reads node_on_path unknown for a lookup that fails, with nothing of the error in the tags', async () => {
      nodeLookup.mockRejectedValue(new Error('EACCES C:\\Users\\dev\\bin'));
      await settle({ agentName: 'antigravity' }, late);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ node_on_path: 'unknown' });
      expect(JSON.stringify(reportHandledError.mock.calls[0][1])).not.toContain('Users');
    });

    it('never asks for node for a session whose hooks run on a host, and reads unknown', async () => {
      await settle({ agentName: 'antigravity', hostId: 'host-1' }, late);
      expect(nodeLookup).not.toHaveBeenCalled();
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ node_on_path: 'unknown' });
    });

    // Hooks that run in a distro or behind an SSH target never use this
    // computer's PATH, so a lookup here would answer for the wrong machine.
    it.each([
      ['a WSL CLI target', { cliTarget: { kind: 'wsl', distro: 'Ubuntu' } as StoredCliTarget }],
      ['a WSL shell', { shell: 'wsl.exe -d Ubuntu' }],
    ])('never asks for node for %s, and reads unknown', async (_label, overrides) => {
      await settle({ agentName: 'antigravity', ...overrides }, late);
      expect(nodeLookup).not.toHaveBeenCalled();
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ node_on_path: 'unknown' });
    });

    it('stops waiting on a node lookup that hangs, and reports unknown', async () => {
      vi.useFakeTimers();
      try {
        nodeLookup.mockReturnValue(new Promise(() => undefined));
        noteSessionIdCaptureWindowPassed(session({ agentName: 'antigravity', resuming: false }), null);
        reportSessionIdCaptureOutcome('session-1-long-id', late, 'running');
        await vi.advanceTimersByTimeAsync(2_000);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ node_on_path: 'unknown' });
      } finally {
        vi.useRealTimers();
      }
    });

    it('reads hook_seen yes once a line the agent\'s hooks wrote arrived by the window', async () => {
      await settle({ agentName: 'antigravity', agentHookLineAt: STARTED_AT_MS + 3_000 }, { ...late, capturedBy: 'hook' });
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ hook_seen: 'yes', captured_by: 'hook' });
    });
  });

  // Sentry DESKTOP-4C on 0.72.0: a Codex 0.175.0 board start stopped at "Hooks need review" and
  // gave its id from a hook minutes late. The report could not say whether the spawn had passed
  // hooks Codex confirmed, so the screen read the same whether it counted Kangentic's or the user's own.
  describe('a late capture says whether the spawn passed hooks its agent confirmed', () => {
    it.each(['confirmed', 'not_confirmed'] as const)('sends hook_trust %s', async (state) => {
      await settle({ agentName: 'codex', hookTrust: state }, { ...late, capturedBy: 'hook' });
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ hook_trust: state, captured_by: 'hook' });
    });

    it('sends other, never the raw value, for a stamp that is none of the words', async () => {
      const bogus = 'C:\\Users\\dev\\bogus' as unknown as 'confirmed';
      await settle({ agentName: 'codex', hookTrust: bogus }, { ...late, capturedBy: 'hook' });
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ hook_trust: 'other' });
      expect(JSON.stringify(reportHandledError.mock.calls[0][1])).not.toContain('bogus');
    });

    it('sends no hook_trust for an agent that does not say', async () => {
      await settle({ agentName: 'antigravity' }, late);
      expect(reportHandledError.mock.calls[0][1]).not.toHaveProperty('hook_trust');
    });
  });

  // Sentry DESKTOP-4C and DESKTOP-36: a late or missed id can sit behind the folder trust question.
  describe('a late capture says what came of the folder\'s trust entry', () => {
    it('sends folder_trust write_failed', async () => {
      await settle({ agentName: 'codex', folderTrust: 'write_failed' }, late);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ folder_trust: 'write_failed' });
    });

    it('sends other, never the folder, when one reaches the stamp', async () => {
      const folder = '/home/dev/secret-project/.kangentic/worktrees/7' as unknown as 'written';
      await settle({ agentName: 'codex', folderTrust: folder }, late);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ folder_trust: 'other' });
      expect(JSON.stringify(reportHandledError.mock.calls[0][1])).not.toContain('secret-project');
    });

    it('sends no folder_trust for an agent that does not say', async () => {
      await settle({ agentName: 'antigravity' }, late);
      expect(reportHandledError.mock.calls[0][1]).not.toHaveProperty('folder_trust');
    });
  });

  // Sentry DESKTOP-3A on 0.73.1: an OpenCode with no id could not say which major's plugin it was
  // given, so an OpenCode 2 run on OpenCode 1's wiring read the same as a plugin that failed.
  describe('a late capture says which major\'s activity plugin the spawn wired', () => {
    it.each(['1', '2', 'none'] as const)('sends plugin_major %s', async (pluginMajor) => {
      await settle({ agentName: 'opencode', pluginMajor }, late);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ plugin_major: pluginMajor });
    });

    it('sends other, never the raw value, for a stamp that is none of the words', async () => {
      const bogus = '/home/dev/plugin.mjs' as unknown as '1';
      await settle({ agentName: 'opencode', pluginMajor: bogus }, late);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ plugin_major: 'other' });
      expect(JSON.stringify(reportHandledError.mock.calls[0][1])).not.toContain('plugin.mjs');
    });

    it('sends no plugin_major for an agent that does not say', async () => {
      await settle({ agentName: 'codex' }, late);
      expect(reportHandledError.mock.calls[0][1]).not.toHaveProperty('plugin_major');
    });
  });

  // Sentry DESKTOP-4C: a Codex terminal started with no prompt. Its first prompt
  // came minutes in, the id right behind it, and the report counted that late
  // against the spawn. An agent may have no conversation until someone types.
  describe('a late capture, counted from the first prompt', () => {
    const PROMPT_AT = STARTED_AT_MS + 100_000;
    const capturedAt = (at: number) => ({ kind: 'late', capturedAfterMs: at - STARTED_AT_MS, capturedAt: at, capturedBy: 'hook', filesystemScan: 'empty' } as const);

    it('sends nothing for a session started with no prompt whose id came soon after its first one, and keeps the agent\'s one late report', async () => {
      const onTime = session({ agentName: 'codex', resuming: false, openingPrompt: 'none' });
      noteSessionIdCaptureWindowPassed(onTime, null);
      onTime.promptObservedAt = PROMPT_AT;
      reportSessionIdCaptureOutcome(onTime.id, capturedAt(PROMPT_AT + 3_000), 'running');
      await flushReportChain();
      expect(reportHandledError).not.toHaveBeenCalled();

      // Not spent on it: a capture that is late by its prompt as well still reports.
      await settle(
        { agentName: 'codex', id: 'session-2-long-id', openingPrompt: 'none', promptObservedAt: PROMPT_AT },
        capturedAt(PROMPT_AT + 120_000),
      );
      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({
        opening_prompt: 'none',
        prompt_seen: 'yes',
        captured_after_s: '60-300',
        after_prompt_s: '60-300',
      });
    });

    // Main reads a batch's ids ahead of its events, so the id of a conversation
    // that starts at the first prompt lands before that prompt does.
    it('waits for a prompt that lands just after the id, and reports when none does', async () => {
      vi.useFakeTimers();
      try {
        const promptFollows = session({ agentName: 'codex', resuming: false, openingPrompt: 'none' });
        noteSessionIdCaptureWindowPassed(promptFollows, null);
        reportSessionIdCaptureOutcome(promptFollows.id, capturedAt(PROMPT_AT), 'running');
        promptFollows.promptObservedAt = PROMPT_AT + 400;
        await vi.advanceTimersByTimeAsync(2_000);
        expect(reportHandledError).not.toHaveBeenCalled();

        const noPrompt = session({ agentName: 'codex', resuming: false, openingPrompt: 'none', id: 'session-2-long-id' });
        noteSessionIdCaptureWindowPassed(noPrompt, null);
        reportSessionIdCaptureOutcome(noPrompt.id, capturedAt(PROMPT_AT), 'running');
        await vi.advanceTimersByTimeAsync(1_999);
        expect(reportHandledError).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ prompt_seen: 'no', after_prompt_s: 'none' });
      } finally {
        vi.useRealTimers();
      }
    });

    // On time is "no more than the window", so the edge itself is still on time.
    it('counts a capture exactly one window after the prompt as on time, and one millisecond more as late', async () => {
      const atEdge = session({ agentName: 'codex', resuming: false, openingPrompt: 'none', promptObservedAt: PROMPT_AT });
      noteSessionIdCaptureWindowPassed(atEdge, null);
      reportSessionIdCaptureOutcome(atEdge.id, capturedAt(PROMPT_AT + 30_000), 'running');
      await flushReportChain();
      expect(reportHandledError).not.toHaveBeenCalled();

      const pastEdge = session({ agentName: 'codex', resuming: false, openingPrompt: 'none', promptObservedAt: PROMPT_AT, id: 'session-2-long-id' });
      noteSessionIdCaptureWindowPassed(pastEdge, null);
      reportSessionIdCaptureOutcome(pastEdge.id, capturedAt(PROMPT_AT + 30_001), 'running');
      await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
      expect((reportHandledError.mock.calls[0][0] as Error).name).toBe('AgentSessionIdCapturedLateError');
    });

    it('sends nothing for a quit during the wait for the first prompt, and keeps the agent\'s one late report', async () => {
      vi.useFakeTimers();
      try {
        const waiting = session({ agentName: 'codex', resuming: false, openingPrompt: 'none' });
        noteSessionIdCaptureWindowPassed(waiting, null);
        reportSessionIdCaptureOutcome(waiting.id, capturedAt(PROMPT_AT), 'running');
        shuttingDown.value = true;
        await vi.advanceTimersByTimeAsync(5_000);
        expect(reportHandledError).not.toHaveBeenCalled();

        // Not spent on it: once the quit flag is clear, the agent's next real late capture reports.
        shuttingDown.value = false;
        const next = session({ agentName: 'codex', resuming: false, openingPrompt: 'none', id: 'session-2-long-id' });
        noteSessionIdCaptureWindowPassed(next, null);
        reportSessionIdCaptureOutcome(next.id, capturedAt(PROMPT_AT), 'running');
        await vi.advanceTimersByTimeAsync(5_000);
        expect(reportsNamedLate()).toBe(1);
      } finally {
        shuttingDown.value = false;
        vi.useRealTimers();
      }
    });

    it('does not wait on the checks of an agent that already sent its late report', async () => {
      await settle({ agentName: 'codex' }, capturedAt(PROMPT_AT));
      reportHandledError.mockClear();
      vi.mocked(console.warn).mockClear();

      // A signed-out answer would log its "held no login at launch" line if the second outcome waited for it.
      const loginCheck = vi.fn(async (): Promise<SessionIdLoginEvidence> => 'signed_out');
      const second = session({ agentName: 'codex', resuming: false, id: 'session-2-long-id' });
      noteSessionIdCaptureWindowPassed(second, null, loginCheck);
      reportSessionIdCaptureOutcome(second.id, capturedAt(PROMPT_AT), 'running');
      await flushReportChain();

      expect(reportHandledError).not.toHaveBeenCalled();
      expect(console.warn).not.toHaveBeenCalled();
    });

    function reportsNamedLate(): number {
      return reportHandledError.mock.calls.filter((call) => (call[0] as Error).name === 'AgentSessionIdCapturedLateError').length;
    }

    it.each(['command_line', 'typed'] as const)('still reports a session whose opening prompt was %s and whose id came 3 s after it', async (openingPrompt) => {
      await settle({ agentName: 'codex', openingPrompt, promptObservedAt: PROMPT_AT }, capturedAt(PROMPT_AT + 3_000));
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ opening_prompt: openingPrompt, after_prompt_s: '1-5' });
    });
  });

  // Sentry DESKTOP-4J and DESKTOP-4C on 0.73.1: the agent was slow to start or to
  // take its first turn, and its id came with that turn. The capture was not slow.
  describe('a late capture that landed with the first prompt', () => {
    const PROMPT_AT = STARTED_AT_MS + 60_000;
    const capturedAt = (at: number) => ({ kind: 'late', capturedAfterMs: at - STARTED_AT_MS, capturedAt: at, capturedBy: 'hook', filesystemScan: 'none' } as const);
    beforeEach(() => { vi.mocked(trackEvent).mockClear(); });
    const COUNTED = expect.objectContaining({ source: 'agent_session_id', reason: 'id_with_first_prompt' });

    /** A session with a prompt on its command line, past the window, then its late id. */
    function outcomeOf(overrides: Partial<ManagedSession>, at: number, options: Parameters<typeof noteSessionIdCaptureWindowPassed>[4] = {}): ManagedSession {
      const target = session({ agentName: 'codex', resuming: false, openingPrompt: 'command_line', ...overrides });
      noteSessionIdCaptureWindowPassed(target, null, null, null, options);
      reportSessionIdCaptureOutcome(target.id, capturedAt(at), 'running');
      return target;
    }

    it.each(['command_line', 'typed'] as const)('is counted and not reported, for an opening prompt that was %s', async (openingPrompt) => {
      outcomeOf({ openingPrompt, promptObservedAt: PROMPT_AT, agentOutputAt: STARTED_AT_MS + 2_000 }, PROMPT_AT + 999);
      await vi.waitFor(() => expect(trackEvent).toHaveBeenCalledWith('app_error', COUNTED));
      expect(trackEvent).toHaveBeenCalledWith('app_error', expect.objectContaining({
        agent: 'codex', opening_prompt: openingPrompt, typed_line_s: '1-5', captured_after_s: '60-300', platform: process.platform,
      }));
      expect(reportHandledError).not.toHaveBeenCalled();
    });

    it('is counted once per agent per run, and leaves the late report for a real one a second after the prompt', async () => {
      outcomeOf({ promptObservedAt: PROMPT_AT }, PROMPT_AT);
      await vi.waitFor(() => expect(trackEvent).toHaveBeenCalledWith('app_error', COUNTED));
      outcomeOf({ promptObservedAt: PROMPT_AT, id: 'session-2-long-id' }, PROMPT_AT);
      await flushReportChain();
      expect(vi.mocked(trackEvent).mock.calls.filter(([, properties]) => properties?.reason === 'id_with_first_prompt')).toHaveLength(1);

      outcomeOf({ promptObservedAt: PROMPT_AT, id: 'session-3-long-id' }, PROMPT_AT + 1_000);
      await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ opening_prompt: 'command_line', after_prompt_s: '1-5' });
    });

    // Main reads the ids of a batch ahead of its events, so the prompt of the id's own turn is not on the row yet.
    it('waits for the prompt that reaches the row just after the id, and reports when none does', async () => {
      vi.useFakeTimers();
      try {
        const promptFollows = outcomeOf({}, PROMPT_AT);
        promptFollows.promptObservedAt = PROMPT_AT + 400;
        await vi.advanceTimersByTimeAsync(2_000);
        expect(trackEvent).toHaveBeenCalledWith('app_error', COUNTED);
        expect(reportHandledError).not.toHaveBeenCalled();

        outcomeOf({ id: 'session-2-long-id' }, PROMPT_AT);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ prompt_seen: 'no', after_prompt_s: 'none' });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // A typed opening is a prompt Kangentic typed, and its turn reaches the row like a command-line one.
  // Sentry DESKTOP-97 was a Kimi Code of this shape: its index line, and so its id, came with its
  // first message, and the prompt event comes from the file that id names.
  describe('a late capture waiting for the prompt of a typed opening', () => {
    const PROMPT_AT = STARTED_AT_MS + 60_000;
    const lateByHook = { kind: 'late', capturedAfterMs: 60_000, capturedAt: PROMPT_AT, capturedBy: 'hook', filesystemScan: 'none' } as const;

    it('holds its report for the prompt, and counts the id when the prompt lands with it', async () => {
      vi.mocked(trackEvent).mockClear();
      vi.useFakeTimers();
      try {
        const typed = session({ agentName: 'codex', resuming: false, openingPrompt: 'typed' });
        noteSessionIdCaptureWindowPassed(typed, null);
        reportSessionIdCaptureOutcome(typed.id, lateByHook, 'running');
        await vi.advanceTimersByTimeAsync(1_000);
        expect(reportHandledError).not.toHaveBeenCalled();

        typed.promptObservedAt = PROMPT_AT + 400;
        await vi.advanceTimersByTimeAsync(1_500);
        expect(trackEvent).toHaveBeenCalledWith('app_error', expect.objectContaining({ reason: 'id_with_first_prompt', opening_prompt: 'typed' }));
        expect(reportHandledError).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('hook_seen at the outcome', () => {
    const confirmedCodex = { agentName: 'codex', hookTrust: 'confirmed', promptObservedAt: STARTED_AT_MS + 10_000 } as const satisfies Partial<ManagedSession>;

    it('is yes for a hook that spoke after the window and before the outcome', async () => {
      const target = session({ ...confirmedCodex, resuming: false });
      noteSessionIdCaptureWindowPassed(target, null);
      target.agentHookLineAt = STARTED_AT_MS + 41_000;
      reportSessionIdCaptureOutcome(target.id, late, 'running');
      await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalled());
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ hook_seen: 'yes', hook_trust: 'confirmed' });
      expect(reportHandledError.mock.calls[0][1]).not.toHaveProperty('hook_finding');
    });

    it.each([
      ['a late id', late, null],
      ['a conversation in the store', never, async () => 'present' as const],
    ])('names trusted hooks that never spoke, given %s', async (_label, outcome, storeCheck) => {
      await settle(confirmedCodex, outcome, storeCheck);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ hook_seen: 'no', hook_finding: 'trusted_never_spoke' });
    });

    it.each([
      ['hooks not confirmed as trusted', { ...confirmedCodex, hookTrust: 'not_confirmed' } satisfies Partial<ManagedSession>, late],
      ['no sign of a conversation', confirmedCodex, never],
    ])('says nothing of the hooks for %s', async (_label, overrides, outcome) => {
      await settle(overrides, outcome);
      expect(reportHandledError.mock.calls[0][1]).not.toHaveProperty('hook_finding');
    });

    // The hook wrote its line and main never read it, so it did speak.
    it('does not say the hooks never spoke when their events file holds a line', async () => {
      const target = session({ ...confirmedCodex, resuming: false });
      noteSessionIdCaptureWindowPassed(target, null, null, async () => 'events');
      reportSessionIdCaptureOutcome(target.id, late, 'running');
      await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalled());
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ hook_seen: 'no', hook_load: 'events' });
      expect(reportHandledError.mock.calls[0][1]).not.toHaveProperty('hook_finding');
    });
  });

  // Sentry DESKTOP-4W: a Cursor print run (`-p`, stream-json) printed nothing
  // visible for about a minute, and its session id came with its first line.
  // No capture path could have been faster, so the window is counted from that
  // output. An agent that drew early and gave its id late still reports.
  describe('a late capture, counted from the agent\'s first output', () => {
    const silentPrintRun = {
      agentName: 'cursor',
      agentCliVersion: '2026.11.19-f005e9d',
      shell: 'bash',
      openingPrompt: 'command_line',
      sessionIdCreation: 'not_asked',
      firstOutputAt: STARTED_AT_MS + 400,
      agentRanAt: STARTED_AT_MS + 4_000,
    } as const satisfies Partial<ManagedSession>;
    const capturedAt = (at: number) => ({ kind: 'late', capturedAfterMs: at - STARTED_AT_MS, capturedAt: at, capturedBy: 'output', filesystemScan: 'none' } as const);

    it('sends nothing for an id that came with the agent\'s first output a minute in, and keeps the agent\'s one late report', async () => {
      const silent = session({ ...silentPrintRun, resuming: false, agentOutputAt: STARTED_AT_MS + 63_000 });
      noteSessionIdCaptureWindowPassed(silent, null);
      reportSessionIdCaptureOutcome(silent.id, capturedAt(STARTED_AT_MS + 64_000), 'running');
      await flushReportChain();
      expect(reportHandledError).not.toHaveBeenCalled();
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('on time by that output'));

      // Not spent on it: the same agent's id a minute after output it drew at 4 s still reports.
      await settleUnseenPrompt(
        { ...silentPrintRun, id: 'session-2-long-id', agentOutputAt: STARTED_AT_MS + 4_000 },
        capturedAt(STARTED_AT_MS + 64_000),
      );
      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect((reportHandledError.mock.calls[0][0] as Error).name).toBe('AgentSessionIdCapturedLateError');
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({
        agent: 'cursor',
        opening_prompt: 'command_line',
        create_chat: 'not_asked',
        prompt_seen: 'no',
        captured_by: 'output',
        captured_after_s: '60-300',
        after_prompt_s: 'none',
        after_output_s: '60-300',
      });
    });

    // A typed opening is a prompt that could change nothing here, as a command-line one is.
    it('does not wait for the unseen prompt of a typed opening when the output already put the id on time', async () => {
      const typed = session({ ...silentPrintRun, openingPrompt: 'typed', resuming: false, agentOutputAt: STARTED_AT_MS + 63_000 });
      noteSessionIdCaptureWindowPassed(typed, null);
      reportSessionIdCaptureOutcome(typed.id, capturedAt(STARTED_AT_MS + 64_000), 'running');
      await flushReportChain();
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('on time by that output'));
      expect(reportHandledError).not.toHaveBeenCalled();
    });

    // With no opening prompt, the first prompt may put the id on time by itself, which outranks the output.
    it('still waits for the first prompt of a session with no opening prompt, even with the output on time', async () => {
      vi.useFakeTimers();
      try {
        const untyped = session({ ...silentPrintRun, openingPrompt: 'none', resuming: false, agentOutputAt: STARTED_AT_MS + 63_000 });
        noteSessionIdCaptureWindowPassed(untyped, null);
        reportSessionIdCaptureOutcome(untyped.id, capturedAt(STARTED_AT_MS + 64_000), 'running');
        await vi.advanceTimersByTimeAsync(100);
        untyped.promptObservedAt = STARTED_AT_MS + 64_400;
        await vi.advanceTimersByTimeAsync(2_000);
        expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining('on time by that output'));
        expect(reportHandledError).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('tags a late id with no output seen as after_output_s none', async () => {
      await settle({ agentName: 'codex' }, { kind: 'late', capturedAfterMs: 64_000, capturedAt: STARTED_AT_MS + 64_000, capturedBy: 'hook', filesystemScan: 'none' });
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ after_output_s: 'none' });
    });

    // On time is "no more than the window", so the edge itself is still on time.
    it('counts a capture exactly one window after the output as on time, and one millisecond more as late', async () => {
      const outputAt = STARTED_AT_MS + 40_000;
      const atEdge = session({ ...silentPrintRun, resuming: false, agentOutputAt: outputAt });
      noteSessionIdCaptureWindowPassed(atEdge, null);
      reportSessionIdCaptureOutcome(atEdge.id, capturedAt(outputAt + 30_000), 'running');
      await flushReportChain();
      expect(reportHandledError).not.toHaveBeenCalled();

      await settleUnseenPrompt({ ...silentPrintRun, id: 'session-2-long-id', agentOutputAt: outputAt }, capturedAt(outputAt + 30_001));
      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ after_output_s: '30-60' });
    });

    // The host's output event and the id scanner read the same chunk, and
    // either can reach main first.
    it('waits for output that lands just after an id the output gave, and reports when none does', async () => {
      vi.useFakeTimers();
      try {
        const outputFollows = session({ ...silentPrintRun, resuming: false });
        noteSessionIdCaptureWindowPassed(outputFollows, null);
        reportSessionIdCaptureOutcome(outputFollows.id, capturedAt(STARTED_AT_MS + 64_000), 'running');
        outputFollows.agentOutputAt = STARTED_AT_MS + 64_300;
        await vi.advanceTimersByTimeAsync(2_000);
        expect(reportHandledError).not.toHaveBeenCalled();

        const noOutput = session({ ...silentPrintRun, resuming: false, id: 'session-2-long-id' });
        noteSessionIdCaptureWindowPassed(noOutput, null);
        reportSessionIdCaptureOutcome(noOutput.id, capturedAt(STARTED_AT_MS + 64_000), 'running');
        await vi.advanceTimersByTimeAsync(1_999);
        expect(reportHandledError).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ after_output_s: 'none' });
      } finally {
        vi.useRealTimers();
      }
    });

    // Output up to the settle after the id is still the output that carried it.
    // Past that it is a later line, so the id was late against it too. The opening
    // prompt is a command line so the prompt rule cannot be what makes it on time.
    it('counts output up to 2 s after the id as the output that carried it, and output 1 ms later as not', async () => {
      vi.useFakeTimers();
      try {
        const captureAt = STARTED_AT_MS + 64_000;
        const atSettleEdge = session({ ...silentPrintRun, resuming: false });
        noteSessionIdCaptureWindowPassed(atSettleEdge, null);
        reportSessionIdCaptureOutcome(atSettleEdge.id, capturedAt(captureAt), 'running');
        atSettleEdge.agentOutputAt = captureAt + 2_000;
        await vi.advanceTimersByTimeAsync(2_000);
        expect(reportHandledError).not.toHaveBeenCalled();

        const pastSettleEdge = session({ ...silentPrintRun, resuming: false, id: 'session-2-long-id' });
        noteSessionIdCaptureWindowPassed(pastSettleEdge, null);
        reportSessionIdCaptureOutcome(pastSettleEdge.id, capturedAt(captureAt), 'running');
        pastSettleEdge.agentOutputAt = captureAt + 2_001;
        await vi.advanceTimersByTimeAsync(2_000);
        expect(reportHandledError).toHaveBeenCalledTimes(1);
        // The output is after the id, so the distance clamps to zero: the lowest bucket, not 'none'.
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ after_output_s: '<1' });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // Sentry DESKTOP-36 recurred on three days for one install's Codex 0.163.0: it
  // ran with its prompt on the command line, exited seconds later on its own, took
  // no prompt and wrote no rollout. That run had no conversation to capture, so it
  // is a launch that died at start and goes to the launch report, not a missed id.
  describe('an agent that exited at start with no conversation', () => {
    /** What a case changes past the session. A store of `unknown` is a store check that could not run. */
    type SettleOptions = {
      outcome?: Parameters<typeof reportSessionIdCaptureOutcome>[1];
      store?: SessionIdStoreEvidence | 'unknown';
      sessionStatus?: string;
      /** The read of what the launch printed. Null, the default, is a row that is gone. */
      readOutput?: (() => Promise<string>) | null;
    };

    /** The DESKTOP-36 shape, with one thing changed per case. Resolves once the report chain has run. */
    async function settleAtCeiling(overrides: Partial<ManagedSession> = {}, options: SettleOptions = {}): Promise<ManagedSession> {
      const diedAtStart = session({
        agentName: 'codex',
        agentCliVersion: '0.163.0 (Codex CLI)',
        resuming: false,
        status: 'exited',
        shell: 'pwsh',
        openingPrompt: 'command_line',
        sessionIdCreation: 'not_asked',
        firstOutputAt: STARTED_AT_MS + 900,
        agentRanAt: STARTED_AT_MS + 5_000,
        agentRanBy: 'synthetic_event',
        exitedAt: STARTED_AT_MS + 34_000,
        ...overrides,
      });
      const store = options.store ?? 'absent';
      noteSessionIdCaptureWindowPassed(diedAtStart, store === 'unknown' ? null : async () => store, async () => 'signed_in');
      reportSessionIdCaptureOutcome(
        diedAtStart.id,
        options.outcome ?? atCeiling,
        options.sessionStatus ?? 'exited',
        () => options.readOutput ?? null,
      );
      await flushReportChain();
      return diedAtStart;
    }

    function sentNames(): string[] {
      return reportHandledError.mock.calls.map((call) => (call[0] as Error).name);
    }

    it('sends one launch report under agent_exited, with the session-id tags, and no capture report', async () => {
      await settleAtCeiling({ exitCode: 1 }, { readOutput: async () => '$ codex\r\nsomething Codex printed before it left\r\n$ ' });

      expect(sentNames()).toEqual(['AgentLaunchAgentExitedError']);
      const [error, eventTags, contexts, fingerprint] = reportHandledError.mock.calls[0];
      expect((error as Error).message).toBe('Agent launch failed: agent_exited (no_conversation)');
      expect(eventTags).toEqual({
        source: 'agent_launch',
        stage: 'agent_exited',
        cause: 'no_conversation',
        platform: process.platform,
        agent: 'codex',
        attempt: '1',
        agent_cli_version: '0.163.0',
        start_path: 'board',
        shell: 'pwsh',
        opening_prompt: 'command_line',
        create_chat: 'not_asked',
        hook_seen: 'no',
        agent_started: 'no',
        first_output: 'yes',
        prompt_seen: 'no',
        settled_by: 'ceiling',
        session_status: 'exited',
        agent_ran_for_s: '15-30',
        agent_life_s: '15-30',
        status_working: 'unknown',
        screen_before_exit: 'unknown',
        // The DESKTOP-4Z shape: the PTY's stand-in for shell output is what said it ran.
        agent_ran_by: 'synthetic_event',
        user_input: 'no',
        system_submit: 'no',
        fs_scan: 'empty',
        id_store: 'absent',
        login: 'signed_in',
        node_on_path: 'yes',
        hook_load: 'unknown',
        exit_code: '1',
        exit_by: 'pty',
        output_class: 'other',
        other_from: 'unknown',
        other_unknown_by: 'no_handoff',
        newest_line: 'bare_prompt',
        clear_shape: 'none',
        place: 'local',
        launcher: 'none',
        typed_route: 'none',
        command_head: 'unknown',
        command_head_kind: 'unknown',
        command_head_since_detection: 'unknown',
        shell_printed: 'before_launch',
        first_output_s: '<1',
        session_age_s: '>300',
        typed_line_bytes: '1024',
        typed_line_s: 'not_run',
        overlay_ceiling: 'no',
        permission_mode: 'none',
        account_kind: 'none',
      });
      expect(contexts).toEqual({});
      expect(fingerprint).toEqual(['agent-launch', 'agent_exited', 'no_conversation']);
    });

    // Sentry DESKTOP-4Z: this was the one launch report that said nothing about
    // what the agent printed or how it ended, so it could not say why.
    describe('says what the launch printed and how it ended', () => {
      function sentTags(): Record<string, string> {
        expect(reportHandledError).toHaveBeenCalledTimes(1);
        return reportHandledError.mock.calls[0][1];
      }

      it('sends the class of output that names a cause, under the same issue, and none of its text', async () => {
        await settleAtCeiling({ exitCode: 139 }, { readOutput: async () => 'running the Acme migration\r\nSegmentation fault\r\n' });
        const tags = sentTags();
        expect(tags).toMatchObject({ cause: 'no_conversation', output_class: 'crashed', exit_code: '139', exit_by: 'pty' });
        expect(tags).not.toHaveProperty('other_from');
        expect(reportHandledError.mock.calls[0][3]).toEqual(['agent-launch', 'agent_exited', 'no_conversation']);
        expect(JSON.stringify([(reportHandledError.mock.calls[0][0] as Error).message, tags])).not.toContain('Acme');
      });

      it('says the shell wrote output that matched no class', async () => {
        await settleAtCeiling({}, { readOutput: async () => '    + CategoryInfo          : ParserError: (:) []\r\nPS C:\\project> ' });
        expect(sentTags()).toMatchObject({ output_class: 'other', other_from: 'shell' });
      });

      // DESKTOP-4Z on 0.64.0: `command_head=present` and cmd's cannot-find-the-path,
      // so a path the head's `.cmd` chain names was gone, and nothing read the shim.
      describe('a .cmd head whose wrapper quotes a target that is gone', () => {
        const wrapper = useGoneWrapperShim();

        it('names the shim\'s shape and that its target is missing, never the path', async () => {
          await settleAtCeiling({ agentCliPath: wrapper.shimPath() }, { readOutput: async () => CMD_PATH_NOT_FOUND });
          const tags = sentTags();
          expect(tags).toMatchObject({
            cause: 'no_conversation',
            output_class: 'no_such_file',
            batch_shim: 'target_missing',
            batch_shim_shape: 'absolute_path',
            shim_target: 'missing',
            shim_target_kind: 'exe',
          });
          expect(JSON.stringify(tags)).not.toContain('codex.exe');
        });

        it('says a shim this would start resolves, with no shape', async () => {
          realFs.writeFileSync(wrapper.shimPath(), '@echo off\r\n"%~dp0codex.exe" %*\r\n');
          await settleAtCeiling({ agentCliPath: wrapper.shimPath() }, { readOutput: async () => CMD_PATH_NOT_FOUND });
          const tags = sentTags();
          expect(tags).toMatchObject({ batch_shim: 'resolves' });
          expect(tags).not.toHaveProperty('batch_shim_shape');
          expect(tags).not.toHaveProperty('shim_target');
        });

        it('reads nothing for a head that is not a batch shim', async () => {
          await settleAtCeiling({ agentCliPath: path.join(os.tmpdir(), 'codex.exe') }, { readOutput: async () => CMD_PATH_NOT_FOUND });
          for (const name of SHIM_TAG_NAMES) expect(sentTags()).not.toHaveProperty(name);
        });

        it('reads nothing off Windows', async () => {
          wrapper.setPlatform('linux');
          await settleAtCeiling({ agentCliPath: wrapper.shimPath() }, { readOutput: async () => CMD_PATH_NOT_FOUND });
          for (const name of SHIM_TAG_NAMES) expect(sentTags()).not.toHaveProperty(name);
        });

        it('reads nothing for output that is not no_such_file', async () => {
          await settleAtCeiling({ agentCliPath: wrapper.shimPath() }, { readOutput: async () => 'Segmentation fault\r\n' });
          for (const name of SHIM_TAG_NAMES) expect(sentTags()).not.toHaveProperty(name);
        });
      });

      // The sweep's retirement masks the code to 0, so the code alone would read as a clean end.
      it('says the sweep ended it, beside the code that retirement masked', async () => {
        await settleAtCeiling({ intentionalExit: true, overrideExitCode: 0, exitCode: 0 });
        expect(sentTags()).toMatchObject({ exit_code: '0', exit_by: 'sweep' });
      });

      // The host can lose the code (a PTY that vanished), and the tag must still say so.
      it('says the code is unknown when the PTY left none, and that the PTY ended it', async () => {
        await settleAtCeiling({ exitCode: null });
        expect(sentTags()).toMatchObject({ exit_code: 'unknown', exit_by: 'pty' });
      });

      // A death at start whose store is present is not a launch failure, so it files the
      // capture report with the output the outcome read, and says when it was read.
      it('files a capture report for a death at start whose store is present, read at the outcome', async () => {
        await settleAtCeiling({ exitCode: 1 }, { store: 'present', readOutput: async () => '$ codex\r\nReady.\r\n$ ' });
        expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError']);
        expect(sentTags()).toMatchObject({ output_read: 'at_outcome', output_class: 'other' });
      });

      // Sentry DESKTOP-4Z printed cmd's "cannot find the path" and could not say
      // whether the path was the CLI's own or one the CLI runs. Every other
      // launch report says that with these tags.
      it('says whether the command head and the launcher are still there, never where', async () => {
        existsSync.mockReturnValue(false);
        await settleAtCeiling(
          { agentCliPath: '/Users/dev/.npm-global/bin/codex', launcherPath: '/Users/dev/secret-project/launch.sh' },
          { readOutput: async () => 'The system cannot find the path specified.\r\n' },
        );
        const tags = sentTags();
        expect(tags).toMatchObject({
          output_class: 'no_such_file',
          command_head: 'missing',
          command_head_since_detection: 'unknown',
          launcher: 'missing',
          shell_printed: 'before_launch',
        });
        expect(JSON.stringify(tags)).not.toContain('/Users/dev');
      });

      it('keeps what the capture window recorded where the launch tags name the same thing', async () => {
        const diedAtStart = session({
          agentName: 'codex',
          agentCliVersion: '0.163.0 (Codex CLI)',
          resuming: false,
          status: 'exited',
          shell: 'pwsh',
          openingPrompt: 'command_line',
          sessionIdCreation: 'not_asked',
          firstOutputAt: STARTED_AT_MS + 900,
          agentRanAt: STARTED_AT_MS + 5_000,
          exitedAt: STARTED_AT_MS + 34_000,
        });
        noteSessionIdCaptureWindowPassed(diedAtStart, async () => 'absent', async () => 'signed_in');
        // Facts that changed on the row after the window read them.
        diedAtStart.shell = '/bin/zsh';
        diedAtStart.startPath = 'retry';
        reportSessionIdCaptureOutcome(diedAtStart.id, atCeiling, 'exited');
        await flushReportChain();

        expect(sentTags()).toMatchObject({ shell: 'pwsh', start_path: 'board', agent: 'codex', agent_cli_version: '0.163.0' });
      });

      it('still sends the report when the read fails', async () => {
        await settleAtCeiling({}, { readOutput: async () => { throw new Error('host gone'); } });
        const tags = sentTags();
        expect(tags.output_class).toBe('unreadable');
        expect(tags).not.toHaveProperty('other_from');
      });

      it.each<[string, (() => Promise<string>) | null]>([
        ['a row that is gone', null],
        // What the host answers for a session it no longer holds, after a restart.
        ['a ring the host no longer holds', async () => ''],
      ])('reads not_read for %s', async (_label, readOutput) => {
        await settleAtCeiling({}, { readOutput });
        const tags = sentTags();
        expect(tags.output_class).toBe('not_read');
        expect(tags).not.toHaveProperty('other_from');
      });

      it('treats a cause that is the user\'s own setup as every launch report does', async () => {
        vi.mocked(trackEvent).mockClear();
        const signedOut = {
          identifyUserSetupFailure: () => ({ failure: 'login_required', line: 'Not logged in as dev@example.test' }),
        } as unknown as AgentParser;
        await settleAtCeiling({ agentParser: signedOut }, { readOutput: async () => 'Not logged in as dev@example.test' });

        // The error's type is what keeps it out of Sentry (launch-user-setup-exclusion.test.ts).
        const [error, tags] = reportHandledError.mock.calls[0];
        expect(error).toBeInstanceOf(AgentUserSetupError);
        expect(tags).toMatchObject({ cause: 'no_conversation', output_class: 'login_required' });
        expect(JSON.stringify(tags)).not.toContain('dev@example.test');
        expect(trackEvent).toHaveBeenCalledWith('spawn_failed', { agent: 'codex', reason: 'login_required' });
      });

      it('posts the read as the outcome lands, ahead of the waits a removal could win', async () => {
        const readOutput = vi.fn(async () => 'output');
        const diedAtStart = session({
          agentName: 'codex',
          resuming: false,
          status: 'exited',
          agentRanAt: STARTED_AT_MS + 5_000,
          exitedAt: STARTED_AT_MS + 10_000,
        });
        noteSessionIdCaptureWindowPassed(diedAtStart, async () => 'absent', async () => 'signed_in');
        reportSessionIdCaptureOutcome(diedAtStart.id, atCeiling, 'exited', () => readOutput);
        expect(readOutput).toHaveBeenCalledTimes(1);
        // So this report lands in its own test.
        await flushReportChain();
      });

      it('reads no output for a session that is no death at start', async () => {
        const readOutput = vi.fn(async () => 'output');
        await settleAtCeiling({ promptObservedAt: STARTED_AT_MS + 6_000 }, { readOutput });
        expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError']);
        expect(readOutput).not.toHaveBeenCalled();
      });

      it('sends one event when another launch report comes while the read is out', async () => {
        let answer: (output: string) => void = () => undefined;
        const diedAtStart = await settleAtCeiling({}, { readOutput: () => new Promise<string>((resolve) => { answer = resolve; }) });
        expect(reportHandledError).not.toHaveBeenCalled();
        reportSessionLaunchFailure({ session: diedAtStart, stage: 'shell_exit', readOutput: null });
        answer('Segmentation fault');
        await flushReportChain();
        expect(sentNames()).toEqual(['AgentLaunchAgentExitedError']);
        expect(sentTags().output_class).toBe('crashed');
      });

      it('sends nothing once the quit has started, since nothing would land', async () => {
        let answer: (output: string) => void = () => undefined;
        await settleAtCeiling({}, { readOutput: () => new Promise<string>((resolve) => { answer = resolve; }) });
        shuttingDown.value = true;
        answer('Segmentation fault');
        await flushReportChain();
        expect(reportHandledError).not.toHaveBeenCalled();
      });
    });

    it('sends it with a store check that could not answer', async () => {
      await settleAtCeiling({}, { store: 'unknown' });
      expect(sentNames()).toEqual(['AgentLaunchAgentExitedError']);
    });

    // A shell outlives the CLI it ran, so the agent-absence sweep is often what
    // ends the PTY. It kills through kill(), and its exit code override is its mark.
    it('sends it for a session the agent-absence sweep retired', async () => {
      await settleAtCeiling({ intentionalExit: true, overrideExitCode: 0 });
      expect(sentNames()).toEqual(['AgentLaunchAgentExitedError']);
    });

    it.each<[string, Partial<ManagedSession>, SettleOptions]>([
      // A person who moved the task away 20 s in did not watch it die at start.
      ['settled by a removal', {}, { outcome: { ...atCeiling, settledBy: 'removed' } }],
      // Nor did one whose move ran cleanup_worktree, which kills and keeps the row.
      ['was stopped by a kill that kept its row', { intentionalExit: true }, {}],
      ['settled at the ceiling still running', { status: 'running', exitedAt: undefined }, { sessionStatus: 'running' }],
      ['ran a full minute', { exitedAt: STARTED_AT_MS + 65_000 }, {}],
      ['never showed it ran', { agentRanAt: undefined }, {}],
      ['ended with no exit recorded', { exitedAt: undefined }, {}],
      ['took a prompt', { promptObservedAt: STARTED_AT_MS + 6_000 }, {}],
      ['wrote its store', {}, { store: 'present' }],
    ])('keeps the capture report for one that %s', async (_label, overrides, options) => {
      await settleAtCeiling(overrides, options);
      expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError']);
    });

    // Sentry DESKTOP-36 on 0.69.0: a Codex 0.171.0 under PowerShell drew its alt screen
    // and was gone before the 30 s window read, which found the shell's prompt back
    // after the typed line. Nothing was typed, no rollout was written, and the row was
    // removed minutes later, so the ceiling route never saw it.
    describe('an exit the window read saw, whatever settled the outcome (Sentry DESKTOP-36 on 0.69.0)', () => {
      interface WindowExitOptions {
        /** The outcome the report settles with. A removal by default. */
        outcome?: Parameters<typeof reportSessionIdCaptureOutcome>[1];
        /** What the window's read finds on screen. */
        outputText?: string;
        /** Runs after the window's read started and before the outcome, as a removal's kill() would. */
        afterWindowRead?: (held: ManagedSession) => void;
      }

      async function settleRemovedAfterWindowExit(
        overrides: Partial<ManagedSession> = {},
        store: SessionIdStoreEvidence | 'unknown' = 'absent',
        options: WindowExitOptions = {},
      ): Promise<void> {
        // No store check at all reads as an answer that never came.
        const storeAnswer = store === 'unknown' ? null : async (): Promise<SessionIdStoreEvidence> => store;
        const exitedByWindow = session({
          agentName: 'codex',
          agentParser: new CodexAdapter() as unknown as AgentParser,
          agentCliVersion: '0.171.0 (Codex CLI)',
          resuming: false,
          status: 'exited',
          shell: 'pwsh',
          openingPrompt: 'command_line',
          sessionIdCreation: 'not_asked',
          firstOutputAt: STARTED_AT_MS + 900,
          // The shell ran the typed line 2 s in, before the window, so the window's read is the print.
          agentOutputAt: STARTED_AT_MS + 2_000,
          agentRanAt: STARTED_AT_MS + 3_000,
          agentRanBy: 'alt_screen',
          exitedAt: STARTED_AT_MS + 100_000,
          ...overrides,
        });
        noteSessionIdCaptureWindowPassed(exitedByWindow, storeAnswer, async () => 'signed_in', null, {
          readOutput: async () => options.outputText ?? launchCaptures.pwsh7AltScreenExited,
        });
        options.afterWindowRead?.(exitedByWindow);
        reportSessionIdCaptureOutcome(exitedByWindow.id, options.outcome ?? never, 'exited');
        await flushReportChain();
      }

      it('sends one launch report under agent_exited and no capture report', async () => {
        await settleRemovedAfterWindowExit();
        expect(sentNames()).toEqual(['AgentLaunchAgentExitedError']);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({
          stage: 'agent_exited',
          cause: 'no_conversation',
          settled_by: 'removed',
          session_status: 'exited',
          output_class: 'other',
          other_from: 'agent_exited',
          output_read: 'window',
          typed_line_s: '1-5',
          id_store: 'absent',
        });
      });

      // A conversation existed, so a missed id is the right name for it.
      it('keeps the capture report when the store is present', async () => {
        await settleRemovedAfterWindowExit({}, 'present');
        expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError']);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ output_class: 'other', other_from: 'agent_exited', output_read: 'window' });
      });

      // A user who quit Codex inside the window reads the same at the read, and is no death at start.
      it.each<[string, Partial<ManagedSession>]>([
        ['took a prompt', { promptObservedAt: STARTED_AT_MS + 2_500 }],
        ['someone typed into', { hasUserInput: true }],
        ['Kangentic typed a command into', { hasSystemSubmit: true }],
      ])('keeps the capture report for one that %s', async (_label, overrides) => {
        await settleRemovedAfterWindowExit(overrides);
        expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError']);
      });

      it('sends nothing more for a session whose launch already reported', async () => {
        await settleRemovedAfterWindowExit({ launchFailureNoted: true });
        expect(reportHandledError).not.toHaveBeenCalled();
      });

      // The real incident: the read ran with nothing stopped, then the removal's kill() set intentionalExit.
      it('sends the launch report when the stop came after the window read', async () => {
        await settleRemovedAfterWindowExit({}, 'absent', { afterWindowRead: (held) => { held.intentionalExit = true; } });
        expect(sentNames()).toEqual(['AgentLaunchAgentExitedError']);
      });

      // A stop types the agent's exit sequence into a young session, so the prompt after it is the stop's doing.
      it('keeps the capture report when the stop came before the window read', async () => {
        await settleRemovedAfterWindowExit({ intentionalExit: true });
        expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError']);
      });

      it('sends the launch report for a shell the sweep retired before the window read', async () => {
        await settleRemovedAfterWindowExit({ intentionalExit: true, overrideExitCode: 0 });
        expect(sentNames()).toEqual(['AgentLaunchAgentExitedError']);
      });

      it('sends the launch report for one typed into whose status record never read working', async () => {
        await settleRemovedAfterWindowExit({ hasUserInput: true, programStatus: { working: 'no', lastScreen: 'idle' } });
        expect(sentNames()).toEqual(['AgentLaunchAgentExitedError']);
      });

      it('keeps the capture report for an untouched one whose status record read working', async () => {
        await settleRemovedAfterWindowExit({ programStatus: { working: 'yes', lastScreen: 'done' } });
        expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError']);
      });

      it('keeps the capture report for one that never worked but was stopped before the read', async () => {
        await settleRemovedAfterWindowExit({ intentionalExit: true, programStatus: { working: 'no', lastScreen: 'idle' } });
        expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError']);
      });

      it('sends no launch report for a late id behind the same exited screen', async () => {
        // Its prompt is never seen, so the outcome waits 2 s for one.
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
          await settleRemovedAfterWindowExit({}, 'absent', { outcome: late });
          await vi.advanceTimersByTimeAsync(2_000);
          expect(sentNames()).toEqual(['AgentSessionIdCapturedLateError']);
        } finally {
          vi.useRealTimers();
        }
      });

      it('keeps the capture report when the agent was still running at the read', async () => {
        await settleRemovedAfterWindowExit({}, 'absent', { outputText: launchCaptures.pwsh7AltScreenHolding });
        expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError']);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ output_class: 'other', other_from: 'agent_running' });
      });

      it('keeps the capture report when the print is a class other than other', async () => {
        await settleRemovedAfterWindowExit({}, 'absent', { outputText: launchCaptures.pwsh7MissingHead });
        expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError']);
        expect(reportHandledError.mock.calls[0][1].output_class).not.toBe('other');
      });

      it('sends the launch report when the store check could not answer', async () => {
        await settleRemovedAfterWindowExit({}, 'unknown');
        expect(sentNames()).toEqual(['AgentLaunchAgentExitedError']);
      });

      // The death at start outranks the unused-terminal drop: the agent exited on its own, so someone should hear.
      it('sends the launch report for an unused-terminal shape whose agent exited on its own', async () => {
        await settleRemovedAfterWindowExit({ openingPrompt: 'none' });
        expect(sentNames()).toEqual(['AgentLaunchAgentExitedError']);
      });

      // A shell that ran its line after the window is read a capture window later, then the row is removed.
      it('sends the launch report with the read moment for a shell that ran its line after the window', async () => {
        vi.useFakeTimers();
        try {
          vi.setSystemTime(STARTED_AT_MS + 30_000);
          const held = session({
            agentName: 'codex',
            agentParser: new CodexAdapter() as unknown as AgentParser,
            agentCliVersion: '0.171.0 (Codex CLI)',
            resuming: false,
            status: 'exited',
            shell: 'pwsh',
            openingPrompt: 'command_line',
            sessionIdCreation: 'not_asked',
            firstOutputAt: STARTED_AT_MS + 900,
            agentRanAt: STARTED_AT_MS + 60_000,
            agentRanBy: 'alt_screen',
            exitedAt: STARTED_AT_MS + 100_000,
          });
          let screen = launchCaptures.pwsh7Holding;
          noteSessionIdCaptureWindowPassed(held, async () => 'absent', async () => 'signed_in', null, { readOutput: async () => screen });
          await vi.advanceTimersByTimeAsync(28_000);
          screen = launchCaptures.pwsh7AltScreenExited;
          held.agentOutputAt = STARTED_AT_MS + 58_000;
          noteTypedLineRan(held);
          await vi.advanceTimersByTimeAsync(31_000);
          reportSessionIdCaptureOutcome(held.id, { kind: 'never', settledBy: 'removed', settledAt: STARTED_AT_MS + 95_000, filesystemScan: 'empty' }, 'exited');
          await vi.advanceTimersByTimeAsync(5_000);
          expect(sentNames()).toEqual(['AgentLaunchAgentExitedError']);
          expect(reportHandledError.mock.calls[0][1]).toMatchObject({ output_read: 'after_line', other_from: 'agent_exited' });
        } finally {
          vi.useRealTimers();
        }
      });
    });

    // Sentry DESKTOP-36 on 0.69.0, the second event: a board Codex 0.172.0 under zsh on a Mac,
    // still running at the ceiling. Its shell never ran the typed line (no handoff clear in five
    // minutes), and the only sign it ran was the PTY tracker's stand-in Prompt. There was never
    // an agent to give an id, so it is a launch that never started, not a missed capture.
    describe('a launch whose shell never ran the typed line (Sentry DESKTOP-36 on 0.69.0, zsh)', () => {
      /** zsh still loading its startup files: no clear, no typed line run. */
      const zshStillLoading = 'Last login: Sat Dec  5 16:58:01 on ttys002\r\nloading nvm...\r\n';
      /** The same shell once it ran the line, with a handoff clear Kangentic did not recognize. */
      const zshClearedUnrecognized = `${zshStillLoading}\x1b[H\x1b[2J\x1b[3J`;

      interface NeverRanOptions {
        store?: SessionIdStoreEvidence;
        /** What the read at the outcome finds. The window's read always finds `zshStillLoading`. */
        outcomeText?: string;
        /** How the id capture settled. Defaults to the ceiling. */
        outcome?: Parameters<typeof reportSessionIdCaptureOutcome>[1];
        /** The row's status at the outcome. Defaults to `running`; `null` is a removed row. */
        status?: string | null;
      }

      async function settleNeverRan(overrides: Partial<ManagedSession> = {}, options: NeverRanOptions = {}): Promise<{ held: ManagedSession; reads: number }> {
        let reads = 0;
        const readOutput = async (): Promise<string> => {
          reads += 1;
          return reads === 1 ? zshStillLoading : (options.outcomeText ?? zshStillLoading);
        };
        const held = session({
          agentName: 'codex',
          agentParser: new CodexAdapter() as unknown as AgentParser,
          agentCliVersion: '0.172.0 (Codex CLI)',
          resuming: false,
          status: 'running',
          shell: '/bin/zsh',
          openingPrompt: 'command_line',
          sessionIdCreation: 'not_asked',
          firstOutputAt: STARTED_AT_MS + 900,
          // The stand-in Prompt the PTY tracker pushes for shell output, and nothing else.
          agentHookObservedAt: STARTED_AT_MS + 16_000,
          agentRanAt: STARTED_AT_MS + 16_000,
          agentRanBy: 'synthetic_event',
          ...overrides,
        });
        const store = options.store ?? 'absent';
        noteSessionIdCaptureWindowPassed(held, async () => store, async () => 'signed_in', null, { readOutput });
        reportSessionIdCaptureOutcome(held.id, options.outcome ?? atCeiling, options.status === undefined ? 'running' : options.status);
        await flushReportChain();
        await flushReportChain();
        // A getter, so a caller that steps an outcome on reads the count as it then stands.
        return { held, get reads() { return reads; } };
      }

      it('sends it to the launch report as never_started, with no capture report', async () => {
        const { held } = await settleNeverRan();
        expect(sentNames()).toEqual(['AgentLaunchNeverStartedError']);
        const eventTags = reportHandledError.mock.calls[0][1] as Record<string, string>;
        expect(eventTags).toMatchObject({
          source: 'agent_launch',
          stage: 'never_started',
          judge: 'id_ceiling',
          agent: 'codex',
          settled_by: 'ceiling',
          session_status: 'running',
          agent_ran_by: 'synthetic_event',
          typed_line_s: 'not_run',
          hook_seen: 'no',
          id_store: 'absent',
          output_class: 'other',
          clear_shape: 'none',
          output_read: 'at_outcome',
          window_output_class: 'other',
        });
        expect(eventTags.host_gap).toBeDefined();
        expect(held.launchFailureNoted).toBe(true);
      });

      it('reads the output again at the outcome, beside the window\'s read', async () => {
        const { reads } = await settleNeverRan();
        expect(reads).toBe(2);
      });

      // A host restarted since the window holds no ring, so its empty answer is no output at all.
      it('keeps the window\'s print when the read at the outcome finds no ring', async () => {
        await settleNeverRan({}, { outcomeText: '' });
        expect(sentNames()).toEqual(['AgentLaunchNeverStartedError']);
        const eventTags = reportHandledError.mock.calls[0][1] as Record<string, string>;
        expect(eventTags).toMatchObject({ output_read: 'window', output_class: 'other', clear_shape: 'none' });
        expect(eventTags.window_output_class).toBeUndefined();
      });

      it('sends nothing more for a session whose launch already reported', async () => {
        await settleNeverRan({ launchFailureNoted: true });
        expect(reportHandledError).not.toHaveBeenCalled();
      });

      // A launch that never started is not a missed id, so Codex's spent capture report does not hide it.
      it('still sends one once the agent\'s capture report is spent this run, and no second capture report', async () => {
        await settleNeverRan({ id: 'session-spent-long-id', altScreenEnteredAt: STARTED_AT_MS + 2_000 });
        expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError']);
        await settleNeverRan({ id: 'session-never-ran-long-id' });
        expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError', 'AgentLaunchNeverStartedError']);
        await settleNeverRan({ id: 'session-cleared-long-id' }, { outcomeText: zshClearedUnrecognized });
        expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError', 'AgentLaunchNeverStartedError']);
      });

      // Any sign only the agent makes says it ran, and its missing id is a real miss.
      it.each<[string, Partial<ManagedSession>]>([
        ['a line its own hooks wrote', { agentHookLineAt: STARTED_AT_MS + 20_000 }],
        ['its alt screen', { altScreenEnteredAt: STARTED_AT_MS + 20_000 }],
        ['its SessionStart', { agentStartObservedAt: STARTED_AT_MS + 20_000 }],
        // A status line's events come with no hook line, so only this field records them.
        ['an event of its own with no hook line', { agentOwnEventAt: STARTED_AT_MS + 20_000 }],
        ['its end signal', { agentEndSignaledAt: STARTED_AT_MS + 20_000 }],
        ['an id it gave', { agentIdReportedAt: STARTED_AT_MS + 20_000 }],
      ])('keeps the capture report for one that showed %s', async (_label, overrides) => {
        await settleNeverRan(overrides);
        expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError']);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ output_read: 'window' });
      });

      // The route is the ceiling of a row still running, nothing else.
      it.each<[string, NeverRanOptions]>([
        ['a ceiling that found the row exited', { status: 'exited' }],
        ['a ceiling that found the row suspended', { status: 'suspended' }],
        ['a removed row', { outcome: never, status: null }],
        ['a removal that still read the row as running', { outcome: never, status: 'running' }],
      ])('does not send it as never_started for %s', async (_label, options) => {
        await settleNeverRan({}, options);
        expect(sentNames()).not.toContain('AgentLaunchNeverStartedError');
      });

      it('does not send it as never_started once the launch named a failure', async () => {
        await settleNeverRan({ launchFailureIdentifiedAt: STARTED_AT_MS + 10_000 });
        expect(sentNames()).not.toContain('AgentLaunchNeverStartedError');
      });

      // A print read after Kangentic or a person stopped it shows the stop, not the shell.
      it('does not send it as never_started when the read at the outcome came after a stop', async () => {
        await settleNeverRan({ intentionalExit: true });
        expect(sentNames()).not.toContain('AgentLaunchNeverStartedError');
      });

      // The read at the outcome is wider than the route: a removed or paused row reads too.
      it.each<[string, NeverRanOptions]>([
        ['a removed row', { outcome: never, status: null }],
        ['a suspended row removed at the outcome', { outcome: never, status: 'suspended' }],
      ])('reads the output again for %s, and carries the window\'s class beside it', async (_label, options) => {
        const { reads } = await settleNeverRan({}, { ...options, outcomeText: zshClearedUnrecognized });
        expect(reads).toBe(2);
        expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError']);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ output_read: 'at_outcome', window_output_class: 'other' });
      });

      it('reads once for a late id, which is no never-captured outcome', async () => {
        // Its prompt is never seen, so the outcome waits 2 s for one.
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
          const settled = await settleNeverRan({}, { outcome: late });
          await vi.advanceTimersByTimeAsync(2_000);
          expect(sentNames()).toEqual(['AgentSessionIdCapturedLateError']);
          expect(settled.reads).toBe(1);
        } finally {
          vi.useRealTimers();
        }
      });

      it('keeps the capture report when the read at the outcome found a clear Kangentic did not recognize', async () => {
        await settleNeverRan({}, { outcomeText: zshClearedUnrecognized });
        expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError']);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ output_read: 'at_outcome', window_output_class: 'other' });
        expect(reportHandledError.mock.calls[0][1].clear_shape).not.toBe('none');
      });

      // Sentry DESKTOP-36 on 0.75.0: a workflow's Codex under zsh on Ubuntu 22.04. The event held only
      // tags, so this print is a stand-in for them: a question from a startup file, under the rows it erased.
      const zshQuestionUnderErasedRows = `${zshStillLoading}${'\x1b[K\r\n'.repeat(4)}Would you like to update the plugins? [Y/n] `;

      it('sends it as never_started when the shell stopped at a question under rows it had erased', async () => {
        const { readTags } = classifiedOutputOf(session({ agentName: 'codex', resuming: false }), zshQuestionUnderErasedRows);
        expect(readTags).toMatchObject({ clear_shape: 'row_erases', other_unknown_by: 'no_handoff', newest_line: 'question' });

        await settleNeverRan({ startPath: 'workflow' }, { outcomeText: zshQuestionUnderErasedRows });

        expect(sentNames()).toEqual(['AgentLaunchNeverStartedError']);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ stage: 'never_started', judge: 'id_ceiling', clear_shape: 'row_erases', newest_line: 'question' });
      });

      it('keeps the capture report for erased rows with no question after them, which can be a clear Kangentic does not know', async () => {
        const erasedRowsThenText = `${zshStillLoading}${'\x1b[K\r\n'.repeat(4)}something the agent drew\r\n`;
        expect(classifiedOutputOf(session(), erasedRowsThenText).readTags).toMatchObject({ clear_shape: 'row_erases', other_unknown_by: 'no_handoff' });

        await settleNeverRan({}, { outcomeText: erasedRowsThenText });

        expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError']);
      });

      // Five Debian 12 events of 2026-12-24 (0.73.1, bash): the shell ran the line and Codex drew nothing.
      it('keeps the capture report for a bash that ran the line and an agent that then drew nothing', async () => {
        const bashRanTheLine = 'dev@host:~/project$ clear; codex\r\n\x1b[H\x1b[2J\x1b[3J';
        expect(classifiedOutputOf(session(), bashRanTheLine).readTags).toMatchObject({ clear_shape: 'ed2', other_from: 'agent_running' });

        // `agentOutputAt` stays unset, so the print alone decides.
        await settleNeverRan({ shell: '/bin/bash' }, { outcomeText: bashRanTheLine });

        expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError']);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ output_read: 'at_outcome', clear_shape: 'ed2' });
      });

      it('keeps the capture report for a print that handed off to the agent and ends in a question', async () => {
        const handedOffThenAsked = 'dev@host:~/project$ clear; codex\r\n\x1b[H\x1b[2J\x1b[3JWould you like to update the plugins? [Y/n] ';
        const { readTags } = classifiedOutputOf(session(), handedOffThenAsked);
        expect(readTags).toMatchObject({ clear_shape: 'ed2', other_from: 'agent_running' });

        await settleNeverRan({ shell: '/bin/bash' }, { outcomeText: handedOffThenAsked });

        expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError']);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ output_read: 'at_outcome', clear_shape: 'ed2' });
      });

      it('keeps the capture report when the store holds a conversation', async () => {
        await settleNeverRan({}, { store: 'present' });
        expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError']);
      });

      it('keeps the capture report for a shell that ran the line', async () => {
        await settleNeverRan({ agentOutputAt: STARTED_AT_MS + 2_000 });
        expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError']);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ output_read: 'window' });
      });

      // An adapter that reports its start, with no sign at all, belongs to the timer and the sweep,
      // which own its pause and its retry. This route must not take its one launch report first.
      it('leaves a silent launch of an adapter that reports its start to the timer and the sweep', async () => {
        const { held } = await settleNeverRan({
          agentName: 'claude',
          agentParser: new ClaudeAdapter() as unknown as AgentParser,
          reportsAgentStart: true,
          agentHookObservedAt: undefined,
          agentRanAt: undefined,
          agentRanBy: undefined,
        });
        expect(sentNames()).not.toContain('AgentLaunchNeverStartedError');
        expect(held.launchFailureNoted).not.toBe(true);
      });
    });

    it('sends nothing more for a session whose launch already reported, so one run never sends both', async () => {
      await settleAtCeiling({ launchFailureNoted: true });
      expect(reportHandledError).not.toHaveBeenCalled();
    });

    // Measured on Codex 0.171.0 (task #1182), with no failure named: the sweep's
    // kill landed 116 s after the agent ran, and the shell's prompt, the last
    // output, 0.5 s after it died.
    it('times a session the sweep retired by its last output, not by the sweep\'s kill', async () => {
      await settleAtCeiling({
        agentRanAt: STARTED_AT_MS + 6_000,
        lastOutputAt: STARTED_AT_MS + 6_500,
        exitedAt: STARTED_AT_MS + 122_000,
        intentionalExit: true,
        overrideExitCode: 0,
      });
      expect(sentNames()).toEqual(['AgentLaunchAgentExitedError']);
    });

    it.each<[string, Partial<ManagedSession>]>([
      ['printed for a minute before the sweep found it gone', { lastOutputAt: STARTED_AT_MS + 70_000, intentionalExit: true, overrideExitCode: 0 }],
      ['ended on its own, whatever it printed last', { lastOutputAt: STARTED_AT_MS + 6_500 }],
      // Its last output came before the agent ran, so it says nothing of the agent's end.
      ['printed nothing after its agent ran before the sweep found it gone', { lastOutputAt: STARTED_AT_MS + 5_000, intentionalExit: true, overrideExitCode: 0 }],
    ])('keeps the capture report for a session that %s', async (_label, overrides) => {
      await settleAtCeiling({ agentRanAt: STARTED_AT_MS + 6_000, exitedAt: STARTED_AT_MS + 122_000, ...overrides });
      expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError']);
    });

    // Sentry DESKTOP-36 on 0.74.0: a board Codex 0.179.0 under PowerShell 7 with its prompt on the
    // command line, typed into, that ran for minutes and exited 0 by itself. It wrote no rollout and
    // its own status record never read `working`, so no turn ran and there was no conversation.
    describe('an agent that left without ever working (Sentry DESKTOP-36 on 0.74.0)', () => {
      const leftUnused = {
        agentCliVersion: '0.179.0 (Codex CLI)',
        hasUserInput: true,
        agentOutputAt: STARTED_AT_MS + 2_000,
        agentRanBy: 'alt_screen',
        exitedAt: STARTED_AT_MS + 185_000,
        exitCode: 0,
        programStatus: { working: 'no', lastScreen: 'idle' },
      } satisfies Partial<ManagedSession>;
      const printed = { readOutput: async () => 'something Codex printed before it left\r\n' };

      it('goes to the launch report, and says what screen was up', async () => {
        await settleAtCeiling(leftUnused, printed);
        expect(sentNames()).toEqual(['AgentLaunchAgentExitedError']);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({
          stage: 'agent_exited',
          cause: 'no_conversation',
          user_input: 'yes',
          agent_life_s: '60-300',
          exit_code: '0',
          output_class: 'other',
          status_working: 'no',
          screen_before_exit: 'idle',
        });
      });

      // The sweep retires a shell whose agent is gone, and masks its exit code to 0.
      it('goes there when the sweep retired its shell', async () => {
        await settleAtCeiling({ ...leftUnused, intentionalExit: true, overrideExitCode: 0 }, printed);
        expect(sentNames()).toEqual(['AgentLaunchAgentExitedError']);
      });

      it('names the startup dialog it left from', async () => {
        await settleAtCeiling({ ...leftUnused, programStatus: { working: 'no', lastScreen: 'trust_prompt' } }, printed);
        expect(sentNames()).toEqual(['AgentLaunchAgentExitedError']);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ status_working: 'no', screen_before_exit: 'trust_prompt' });
      });

      // Quit while it still loads, Codex 0.179.0 writes no record at all. A version known to write one
      // for every turn ran none, so its silence is the same proof.
      const quitWhileLoading = {
        ...leftUnused,
        agentParser: new CodexAdapter() as unknown as AgentParser,
        programStatus: { working: 'no_records', lastScreen: 'unknown' },
      } satisfies Partial<ManagedSession>;

      it('goes there with no record at all from a version that writes one for every turn', async () => {
        await settleAtCeiling(quitWhileLoading, printed);
        expect(sentNames()).toEqual(['AgentLaunchAgentExitedError']);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ status_working: 'no_records', screen_before_exit: 'unknown' });
      });

      it.each<[string, string | null]>([
        ['too old to write them', '0.170.0'],
        ['with no known version', null],
      ])('keeps the capture report when no record came from a Codex %s', async (_label, agentCliVersion) => {
        await settleAtCeiling({ ...quitWhileLoading, agentCliVersion }, printed);
        expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError']);
      });

      // Every other answer is a missed id, or not proof that there was nothing to miss.
      it.each<[string, Partial<ManagedSession>, SessionIdStoreEvidence | 'unknown']>([
        ['its record did read working', { programStatus: { working: 'yes', lastScreen: 'idle' } }, 'absent'],
        ['no record came and its adapter does not promise any', { programStatus: { working: 'no_records', lastScreen: 'unknown' } }, 'absent'],
        ['nothing read its records', { programStatus: undefined }, 'absent'],
        ['its store holds a conversation', {}, 'present'],
        ['its store could not be read', {}, 'unknown'],
        ['a prompt was seen', { promptObservedAt: STARTED_AT_MS + 20_000 }, 'absent'],
        ['Kangentic suspended it', { intentionalExit: true }, 'absent'],
      ])('keeps the capture report as an error when %s', async (_label, overrides, store) => {
        await settleAtCeiling({ ...leftUnused, ...overrides }, { ...printed, store });
        expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError']);
        expect(reportHandledError.mock.calls[0][4]).toBe('error');
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({
          status_working: (overrides.programStatus ?? ('programStatus' in overrides ? { working: 'unknown' } : leftUnused.programStatus)).working,
        });
      });

      // Someone opened it, typed /quit and left. Nothing was asked of it, so nothing went wrong.
      it('sends nothing for one started with no opening prompt', async () => {
        await settleAtCeiling({ ...leftUnused, openingPrompt: 'none' }, printed);
        expect(reportHandledError).not.toHaveBeenCalled();
      });

      it('keeps the capture report when no filesystem scan looked', async () => {
        await settleAtCeiling(leftUnused, { ...printed, outcome: { ...atCeiling, filesystemScan: 'none' } });
        expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError']);
      });

      // A turn that ran made a conversation, so an exit seconds later still lost its id.
      it('keeps the capture report for a session that worked and was gone inside a minute', async () => {
        await settleAtCeiling({ programStatus: { working: 'yes', lastScreen: 'done' } }, printed);
        expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError']);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ status_working: 'yes', screen_before_exit: 'done' });
      });
    });

    // Sentry DESKTOP-36 on 0.64.0: a Codex dead at start whose shell the sweep retired
    // measured past the minute, because the shell's repaints kept its last output moving.
    describe('a death at start the minute missed (Sentry DESKTOP-36)', () => {
      const sweptLate = {
        agentRanAt: STARTED_AT_MS + 5_000,
        lastOutputAt: STARTED_AT_MS + 95_000,
        exitedAt: STARTED_AT_MS + 125_000,
        intentionalExit: true,
        overrideExitCode: 0,
      } satisfies Partial<ManagedSession>;
      const cmdCannotFindThePath = 'Microsoft Windows [Version 10.0.26200]\r\nThe system cannot find the path specified.\r\n';

      it('sends output that names a failure to the launch report, and no capture report', async () => {
        await settleAtCeiling(sweptLate, { readOutput: async () => cmdCannotFindThePath });

        expect(sentNames()).toEqual(['AgentLaunchAgentExitedError']);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ cause: 'no_conversation', output_class: 'no_such_file', exit_by: 'sweep', agent_life_s: '60-300' });
      });

      it('keeps the capture report for output that names nothing, now with what it printed and how it ended', async () => {
        await settleAtCeiling(sweptLate, { readOutput: async () => 'something Codex printed before it left\r\n' });

        expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError']);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({
          source: 'agent_session_id',
          output_class: 'other',
          other_from: 'unknown',
          other_unknown_by: 'no_handoff',
          exit_by: 'sweep',
          exit_code: expect.any(String),
          agent_life_s: '60-300',
          agent_ran_for_s: '60-300',
        });
      });

      // A turn that ran made a conversation, so a failure's words on screen do not end it at start.
      it('keeps the capture report, with the identified class, when its status record read working', async () => {
        await settleAtCeiling({ ...sweptLate, programStatus: { working: 'yes', lastScreen: 'done' } }, { readOutput: async () => cmdCannotFindThePath });

        expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError']);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ output_class: 'no_such_file', status_working: 'yes' });
      });

      it('still reads the output of an agent whose capture report is spent', async () => {
        await settleAtCeiling({ id: 'session-2-long-id' }, { store: 'present' });
        expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError']);
        const readOutput = vi.fn(async () => cmdCannotFindThePath);

        await settleAtCeiling(sweptLate, { readOutput });

        expect(readOutput).toHaveBeenCalledTimes(1);
        expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError', 'AgentLaunchAgentExitedError']);
      });

      // A store that holds a conversation means the agent did make one, so even output that
      // names a failure is no death at start with nothing to capture.
      it('keeps the capture report, with the identified class, when the agent\'s store holds a conversation', async () => {
        await settleAtCeiling(sweptLate, { store: 'present', readOutput: async () => cmdCannotFindThePath });

        expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError']);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({
          source: 'agent_session_id',
          id_store: 'present',
          output_class: 'no_such_file',
          exit_by: 'sweep',
        });
      });

      it('files the capture report as unreadable when the read of its output fails', async () => {
        await settleAtCeiling(sweptLate, { readOutput: async () => { throw new Error('host gone'); } });

        expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError']);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ output_class: 'unreadable' });
        expect(reportHandledError.mock.calls[0][1]).not.toHaveProperty('other_from');
      });

      it('files the capture report as not_read when there is no reader for its output', async () => {
        await settleAtCeiling(sweptLate, { readOutput: null });

        expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError']);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ output_class: 'not_read' });
        expect(reportHandledError.mock.calls[0][1]).not.toHaveProperty('other_from');
      });
    });

    // The agent ran and no end was recorded: the tag says whether its session is still up.
    it.each<[string, Partial<ManagedSession>, string]>([
      ['running', { status: 'running' }, 'running'],
      ['not running', { status: 'exited' }, 'unknown'],
    ])('reads agent_life_s as %s when the agent ran and no exit was recorded', async (_label, overrides, expected) => {
      await settleAtCeiling(
        { agentRanAt: STARTED_AT_MS + 5_000, exitedAt: undefined, ...overrides },
        { sessionStatus: overrides.status },
      );

      expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError']);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ agent_life_s: expected });
    });

    // Measured on Codex 0.171.0 (task #1182): a project config it refused ended it
    // 6 s in under PowerShell, and the sweep retired the shell at its 120 s start
    // ceiling, so the PTY's exit landed 116 s after the agent ran, past the
    // minute above. Its launch report had already named the failure.
    it('sends no capture report for a launch that already reported, however late the sweep ended it', async () => {
      await settleAtCeiling({
        agentCliVersion: '0.171.0 (Codex CLI)',
        agentRanAt: STARTED_AT_MS + 6_000,
        exitedAt: STARTED_AT_MS + 122_000,
        intentionalExit: true,
        overrideExitCode: 0,
        launchFailureNoted: true,
      });
      expect(reportHandledError).not.toHaveBeenCalled();
    });

    it('marks the session reported, so no later launch report for it goes', async () => {
      const diedAtStart = await settleAtCeiling();
      expect(diedAtStart.launchFailureNoted).toBe(true);
    });

    it('sends one launch report per agent per run, and leaves the agent\'s capture report for a real miss', async () => {
      await settleAtCeiling();
      await settleAtCeiling({ id: 'session-2-long-id' });
      expect(sentNames()).toEqual(['AgentLaunchAgentExitedError']);

      await settleAtCeiling({ id: 'session-3-long-id' }, { store: 'present' });
      expect(sentNames()).toEqual(['AgentLaunchAgentExitedError', 'AgentSessionIdNotCapturedError']);

      // Another agent's death at start is its own report.
      await settleAtCeiling({ id: 'session-4-long-id', agentName: 'gemini' });
      expect(reportHandledError.mock.calls.map((call) => [(call[0] as Error).name, call[1].agent])).toEqual([
        ['AgentLaunchAgentExitedError', 'codex'],
        ['AgentSessionIdNotCapturedError', 'codex'],
        ['AgentLaunchAgentExitedError', 'gemini'],
      ]);
    });

    it('still sends the launch report after the agent spent its capture report', async () => {
      await settleAtCeiling({ id: 'session-2-long-id' }, { store: 'present' });
      // The agent's capture latch is spent, and the launch report still reads the output.
      await settleAtCeiling({ exitCode: 139 }, { readOutput: async () => 'Segmentation fault\r\n' });
      expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError', 'AgentLaunchAgentExitedError']);
      expect(reportHandledError.mock.calls[1][1]).toMatchObject({ output_class: 'crashed', exit_code: '139' });
    });

    // The shape lets the session past the early latch check, so only the check
    // after the store read keeps a second capture report from going.
    it('sends the agent one capture report when two of its sessions have the shape and a store', async () => {
      await settleAtCeiling({}, { store: 'present' });
      await settleAtCeiling({ id: 'session-2-long-id' }, { store: 'present' });
      expect(sentNames()).toEqual(['AgentSessionIdNotCapturedError']);
    });

    it('keeps the signed-out drop ahead of it', async () => {
      const pastWindow = session({
        agentName: 'codex',
        resuming: false,
        status: 'exited',
        agentRanAt: STARTED_AT_MS + 5_000,
        exitedAt: STARTED_AT_MS + 10_000,
      });
      noteSessionIdCaptureWindowPassed(pastWindow, async () => 'absent', async () => 'signed_out');
      reportSessionIdCaptureOutcome(pastWindow.id, atCeiling, 'exited');
      await flushReportChain();
      expect(reportHandledError).not.toHaveBeenCalled();
    });
  });

  describe('a never-captured session says how long its agent ran', () => {
    // A removal settles the report and then ends the PTY, so the exit lands a moment after it and
    // before or after the tag is read. The end is the earlier of the two, whichever order they land in.
    it('counts an exit that landed after the removal to the removal', async () => {
      await settle({ agentName: 'codex', status: 'exited', agentRanAt: STARTED_AT_MS + 10_000, exitedAt: STARTED_AT_MS + 400_000 }, never);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ settled_by: 'removed', agent_ran_for_s: '60-300' });
    });

    it('counts an agent that exited long before its removal to its own exit', async () => {
      await settle({ agentName: 'codex', status: 'exited', agentRanAt: STARTED_AT_MS + 10_000, exitedAt: STARTED_AT_MS + 12_000 }, never);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ settled_by: 'removed', agent_ran_for_s: '1-5' });
    });

    it.each<[string, Partial<ManagedSession>, Parameters<typeof reportSessionIdCaptureOutcome>[1], string]>([
      ['running for a session still up at the ceiling', { agentRanAt: STARTED_AT_MS + 2_000 }, atCeiling, 'running'],
      ['not_run for an agent that never showed it ran', { exitedAt: STARTED_AT_MS + 40_000, status: 'exited' }, atCeiling, 'not_run'],
      // `remove()` settles the report before it ends the session, so the row has no exit yet.
      ['the time to its removal for a session removed while it ran', { agentRanAt: STARTED_AT_MS + 10_000 }, never, '60-300'],
      ['unknown for a row that ended with no exit recorded', { agentRanAt: STARTED_AT_MS + 2_000, status: 'exited' }, atCeiling, 'unknown'],
    ])('reads %s', async (_label, overrides, outcome, expected) => {
      await settle({ agentName: 'codex', ...overrides }, outcome);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ agent_ran_for_s: expected });
    });
  });

  // Sentry DESKTOP-4Z: a cmd line that printed one error and ran nothing read as an agent that ran,
  // because the PTY tracker's stand-in for any shell output counts. `agent_ran_by` says which sign it was.
  describe('which sign said the agent ran', () => {
    it.each<[string, Partial<ManagedSession>, string]>([
      ['the stand-in for shell output', { agentRanAt: STARTED_AT_MS + 1_000, agentRanBy: 'synthetic_event' }, 'synthetic_event'],
      ['the agent\'s first frame', { agentRanAt: STARTED_AT_MS + 1_000, agentRanBy: 'alt_screen' }, 'alt_screen'],
      ['a run whose sign was not recorded', { agentRanAt: STARTED_AT_MS + 1_000 }, 'unknown'],
      ['an agent that never showed it ran', {}, 'not_run'],
    ])('reads %s', async (_label, overrides, expected) => {
      await settle({ agentName: 'codex', ...overrides }, never);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ agent_ran_by: expected });
    });

    it.each<[string, Pick<SessionEvent, 'type' | 'detail'>, boolean]>([
      ['the PTY tracker\'s stand-in prompt', { type: EventType.Prompt, detail: PromptReason.PtyActivity }, true],
      ['its prompt-match idle', { type: EventType.Idle, detail: IdleReason.Prompt }, true],
      ['its silence idle', { type: EventType.Idle, detail: IdleReason.Silence }, true],
      ['the watchdog idle', { type: EventType.Idle, detail: IdleReason.Timeout }, true],
      ['a hook\'s prompt', { type: EventType.Prompt }, false],
      ['a hook\'s permission idle', { type: EventType.Idle, detail: IdleReason.Permission }, false],
      ['a hook\'s tool start', { type: EventType.ToolStart }, false],
    ])('counts %s as synthetic: %s', (_label, event, expected) => {
      expect(isSyntheticSessionEvent(event)).toBe(expected);
    });
  });

  it('keeps a path or an unrecognized name out of the tags', async () => {
    await settle({ agentName: '/Users/dev/agent', agentCliVersion: '/Users/dev/bin/agent', shell: '/Users/dev/bin/myshell' }, never);

    const [error, eventTags, , fingerprint] = reportHandledError.mock.calls[0];
    expect(eventTags).toMatchObject({ agent: 'other', agent_cli_version: 'unknown' });
    expect(fingerprint).toEqual(['agent-session-id-not-captured', 'other']);
    expect(JSON.stringify([(error as Error).message, eventTags])).not.toContain('/Users/dev');
  });

  // Sentry DESKTOP-36 on 0.62.0: a signed-in Command Terminal Codex opened with no
  // prompt, still running at the ceiling, with no hook line. A Codex makes its
  // conversation at its first turn, so nobody typing for five minutes means no
  // conversation and no id. The store answered `present` for the whole day's
  // folder, so the miss was reported. It now answers about this session.
  describe('a terminal nobody used', () => {
    const untouched = {
      agentName: 'codex',
      agentCliVersion: '0.171.0 (Codex CLI)',
      startPath: 'command_terminal',
      transient: true,
      openingPrompt: 'none',
      sessionIdCreation: 'not_asked',
      firstOutputAt: STARTED_AT_MS + 900,
    } as const satisfies Partial<ManagedSession>;
    /** What `SessionManager` passes for Codex, which declares `conversationStartsAtFirstPrompt`. */
    const codexCapability = { conversationStartsAtFirstPrompt: true } as const;
    /** The DESKTOP-36 0.65.0 store: `absent` at the window, `present` at the settle. */
    const presentAtSettle = (): (() => Promise<SessionIdStoreEvidence>) => vi.fn<() => Promise<SessionIdStoreEvidence>>()
      .mockResolvedValueOnce('absent')
      .mockResolvedValueOnce('present');

    // Sentry DESKTOP-36 on 0.65.0: a Command Terminal Codex 0.169.0 on zsh, closed about 100 s in with
    // no keystroke on its trail. The store read `absent` at the window and `present` at the settle, from
    // a rollout another Codex wrote in the folder. Nobody typed, so it had no conversation of its own.
    describe('that the store reads present for anyway', () => {
      const event065 = {
        ...untouched,
        agentCliVersion: '0.169.0 (Codex CLI)',
        agentRanAt: STARTED_AT_MS + 1_000,
        agentRanBy: 'alt_screen',
      } as const satisfies Partial<ManagedSession>;
      const removedAt100s = { kind: 'never', settledBy: 'removed', settledAt: STARTED_AT_MS + 100_000, filesystemScan: 'empty' } as const;

      it('sends nothing for a Command Terminal nobody typed into', async () => {
        const closed = session({ resuming: false, ...event065 });
        noteSessionIdCaptureWindowPassed(closed, presentAtSettle(), null, null, codexCapability);
        reportSessionIdCaptureOutcome(closed.id, removedAt100s, null);
        await flushReportChain();
        expect(reportHandledError).not.toHaveBeenCalled();
      });

      it('sends nothing for a Command Terminal that was system-submitted but nobody typed into', async () => {
        const closed = session({ resuming: false, ...event065, hasSystemSubmit: true });
        noteSessionIdCaptureWindowPassed(closed, presentAtSettle(), null, null, codexCapability);
        reportSessionIdCaptureOutcome(closed.id, removedAt100s, null);
        await flushReportChain();
        expect(reportHandledError).not.toHaveBeenCalled();
      });

      it('still reports one somebody typed into, and says so', async () => {
        await settle({ ...event065, hasUserInput: true }, removedAt100s, presentAtSettle(), codexCapability);
        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ user_input: 'yes', id_store: 'present', agent_ran_by: 'alt_screen' });
      });

      it('still reports it for an agent that makes its conversation at launch', async () => {
        await settle(event065, removedAt100s, presentAtSettle());
        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ user_input: 'no', id_store: 'present' });
      });

      it('still reports a board session its column typed a command into, and says so', async () => {
        await settle({ ...event065, transient: false, startPath: 'board', hasSystemSubmit: true }, removedAt100s, presentAtSettle(), codexCapability);
        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ start_path: 'board', id_store: 'present', system_submit: 'yes' });
      });
    });

    // Sentry DESKTOP-36 on 0.65.0, its second event: a board task Codex 0.172.0 on zsh that startup
    // recovery started with no prompt, one of five Codex launches in one burst, still running at the
    // ceiling. The store read `absent` at the window and `present` at the settle. Nothing was typed
    // or pasted into it, and no column typed a command into it either.
    describe('a board task startup recovery started, that nothing was submitted to', () => {
      const recovered = {
        ...untouched,
        agentCliVersion: '0.172.0 (Codex CLI)',
        transient: false,
        startPath: 'startup_recovery',
        agentRanAt: STARTED_AT_MS + 1_000,
        agentRanBy: 'alt_screen',
      } as const satisfies Partial<ManagedSession>;

      it('sends nothing', async () => {
        const pastWindow = session({ resuming: false, ...recovered });
        noteSessionIdCaptureWindowPassed(pastWindow, presentAtSettle(), null, null, codexCapability);
        reportSessionIdCaptureOutcome(pastWindow.id, atCeiling, 'running');
        await flushReportChain();
        expect(reportHandledError).not.toHaveBeenCalled();
      });

      it('still reports one whose column typed a command into it, and says so', async () => {
        await settle({ ...recovered, hasSystemSubmit: true }, atCeiling, presentAtSettle(), codexCapability);
        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({
          start_path: 'startup_recovery', system_submit: 'yes', user_input: 'no', id_store: 'present', settled_by: 'ceiling',
        });
      });

      it('still reports one somebody typed into', async () => {
        await settle({ ...recovered, hasUserInput: true }, atCeiling, presentAtSettle(), codexCapability);
        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ user_input: 'yes', system_submit: 'no', id_store: 'present' });
      });

      it('still reports it for an agent that makes its conversation at launch', async () => {
        await settle(recovered, atCeiling, presentAtSettle());
        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ start_path: 'startup_recovery', id_store: 'present' });
      });
    });

    // Sentry DESKTOP-3A on 0.65.0: an OpenCode 2.4.3 Command Terminal, most likely in a WSL distro,
    // still running at the ceiling. Its plugin loaded and heard OpenCode's startup events, none of them
    // a session's, and no prompt came. OpenCode makes its session at the first prompt (2.4.3 measured on
    // Windows and in a distro), and a distro's store reads `unknown`, so only the declaration explains it.
    describe('an OpenCode 2 terminal in a distro', () => {
      const event065 = {
        ...untouched,
        agentName: 'opencode',
        agentCliVersion: 'v2.4.3',
      } as const satisfies Partial<ManagedSession>;
      /** What `SessionManager` passes for OpenCode: the adapter's own declaration. */
      const openCodeCapability = { conversationStartsAtFirstPrompt: new OpenCodeAdapter().runtime.sessionId?.conversationStartsAtFirstPrompt };
      const distroStore = async (): Promise<SessionIdStoreEvidence> => 'unknown';
      const pluginHeardEvents = async (): Promise<SessionIdHookLoadEvidence> => 'events';

      it('sends nothing for one nobody typed into', async () => {
        const pastWindow = session({ resuming: false, ...event065 });
        noteSessionIdCaptureWindowPassed(pastWindow, distroStore, null, pluginHeardEvents, openCodeCapability);
        reportSessionIdCaptureOutcome(pastWindow.id, atCeiling, 'running');
        await flushReportChain();
        expect(reportHandledError).not.toHaveBeenCalled();
      });

      it('still reports one somebody typed into, and says so', async () => {
        const pastWindow = session({ resuming: false, ...event065, hasUserInput: true });
        noteSessionIdCaptureWindowPassed(pastWindow, distroStore, null, pluginHeardEvents, openCodeCapability);
        reportSessionIdCaptureOutcome(pastWindow.id, atCeiling, 'running');
        await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({
          agent: 'opencode', start_path: 'command_terminal', opening_prompt: 'none', prompt_seen: 'no', user_input: 'yes',
          id_store: 'unknown', hook_load: 'events', hook_seen: 'no', settled_by: 'ceiling', session_status: 'running',
        });
      });
    });

    // Sentry DESKTOP-56 on 0.66.0: an Antigravity 1.5.20 Command Terminal, no opening prompt, nobody
    // typed, still running at the ceiling. agy makes its conversation at the first prompt: measured on
    // 1.5.20, untouched for 116 s it fired no hook and its status line's `conversation_id` stayed
    // empty, then the first prompt brought SessionStart and the id within a second. agy has no store
    // check, so only the declaration explains the untouched terminal.
    describe('an Antigravity terminal nobody typed into', () => {
      const event066 = {
        ...untouched,
        agentName: 'antigravity',
        agentCliVersion: '1.5.20',
        agentRanAt: STARTED_AT_MS + 1_000,
        agentRanBy: 'synthetic_event',
      } as const satisfies Partial<ManagedSession>;
      /** What `SessionManager` passes for Antigravity: the adapter's own declaration. */
      const antigravityCapability = { conversationStartsAtFirstPrompt: new AntigravityAdapter().runtime.sessionId?.conversationStartsAtFirstPrompt };

      it('sends nothing', async () => {
        const pastWindow = session({ resuming: false, ...event066 });
        noteSessionIdCaptureWindowPassed(pastWindow, null, null, null, antigravityCapability);
        reportSessionIdCaptureOutcome(pastWindow.id, atCeiling, 'running');
        await flushReportChain();
        expect(reportHandledError).not.toHaveBeenCalled();
      });

      it('still reports one somebody typed into, and says so', async () => {
        await settle({ ...event066, hasUserInput: true }, atCeiling, null, antigravityCapability);
        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({
          agent: 'antigravity', start_path: 'command_terminal', opening_prompt: 'none', prompt_seen: 'no', user_input: 'yes',
          settled_by: 'ceiling', session_status: 'running',
        });
      });
    });

    it('sends nothing, says so locally, and keeps the agent\'s one report', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const noRollout = vi.fn(async (): Promise<SessionIdStoreEvidence> => 'absent');
        const pastWindow = session({ resuming: false, ...untouched });
        noteSessionIdCaptureWindowPassed(pastWindow, noRollout);
        reportSessionIdCaptureOutcome(pastWindow.id, atCeiling, 'running');
        await flushReportChain();

        expect(reportHandledError).not.toHaveBeenCalled();
        expect(warn.mock.calls.some((call) => String(call[0]).includes('no prompt reached it'))).toBe(true);
        // Asked again at the settle, not only at the window.
        expect(noRollout).toHaveBeenCalledTimes(2);

        // Not spent on it: a session of the same agent that was typed into and missed its id still reports.
        await settle({ ...untouched, id: 'session-2-long-id', promptObservedAt: STARTED_AT_MS + 4_000 }, atCeiling, async () => 'present');
        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ prompt_seen: 'yes', id_store: 'present' });
      } finally {
        warn.mockRestore();
      }
    });

    it('sends nothing when the terminal is closed with no conversation made either', async () => {
      const closed = session({ resuming: false, ...untouched });
      noteSessionIdCaptureWindowPassed(closed, async () => 'absent');
      reportSessionIdCaptureOutcome(closed.id, never, 'running');
      await flushReportChain();
      expect(reportHandledError).not.toHaveBeenCalled();
    });

    // These three model a terminal someone typed into whose prompt event was lost, so each
    // carries `hasUserInput`: without it the untouched rule now explains the terminal.
    it('still reports one whose conversation was made after the window, read again at the settle', async () => {
      const madeLater = vi.fn<() => Promise<SessionIdStoreEvidence>>()
        .mockResolvedValueOnce('absent')
        .mockResolvedValueOnce('present');
      await settle({ ...untouched, hasUserInput: true }, atCeiling, madeLater, codexCapability);

      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ opening_prompt: 'none', prompt_seen: 'no', user_input: 'yes', id_store: 'present' });
    });

    it('still reports one that the window saw a conversation for, when the settle read fails', async () => {
      const failsLater = vi.fn<() => Promise<SessionIdStoreEvidence>>()
        .mockResolvedValueOnce('present')
        .mockRejectedValueOnce(new Error('EACCES'));
      await settle({ ...untouched, hasUserInput: true }, atCeiling, failsLater, codexCapability);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ id_store: 'present' });
    });

    it('never drops one on a stale absent: a settle read that fails reads unknown, and reports', async () => {
      const failsLater = vi.fn<() => Promise<SessionIdStoreEvidence>>()
        .mockResolvedValueOnce('absent')
        .mockRejectedValueOnce(new Error('EACCES'));
      await settle({ ...untouched, hasUserInput: true }, atCeiling, failsLater, codexCapability);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ id_store: 'unknown' });
    });

    it.each<[string, Partial<ManagedSession>]>([
      ['was given its prompt on the command line', { openingPrompt: 'command_line' }],
      ['was typed into, with the hook lost', { promptObservedAt: STARTED_AT_MS + 4_000 }],
    ])('still reports one that %s, though its store reads absent', async (_label, overrides) => {
      await settle({ ...untouched, ...overrides }, atCeiling, async () => 'absent');
      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ id_store: 'absent' });
    });

    // Sentry DESKTOP-6Z on 0.69.0: a Kimi Code 2.9.0 Command Terminal on PowerShell, typed into
    // (`user_input=yes`) but never prompted, still running at the ceiling with `id_store=unknown`.
    // Kimi writes a session's index line only at its first message, so text typed and never sent
    // makes no session. The real Kimi check runs over a sandboxed KIMI_CODE_HOME whose index holds
    // only another folder's session.
    describe('a Kimi Code terminal typed into but never sent a message', () => {
      const originalKimiHome = process.env.KIMI_CODE_HOME;
      let kimiHome: string;
      let projectFolder: string;
      let storeCheck: () => Promise<SessionIdStoreEvidence>;
      // Read from the adapter, so dropping its `conversationStartsAtFirstPrompt` declaration fails this block.
      let kimiCapability: { conversationStartsAtFirstPrompt: boolean };
      const event069 = {
        ...untouched,
        agentName: 'kimi',
        agentCliVersion: '2.9.0',
        hasUserInput: true,
        agentRanAt: STARTED_AT_MS + 1_000,
        agentRanBy: 'synthetic_event',
      } as const satisfies Partial<ManagedSession>;

      beforeEach(async () => {
        kimiHome = realFs.mkdtempSync(path.join(os.tmpdir(), 'launch-report-kimi-home-'));
        projectFolder = realFs.mkdtempSync(path.join(os.tmpdir(), 'launch-report-kimi-project-'));
        process.env.KIMI_CODE_HOME = kimiHome;
        const otherSessionDir = path.join(kimiHome, 'sessions', 'wd_other', 'session_other');
        realFs.mkdirSync(otherSessionDir, { recursive: true });
        const line = { sessionId: 'session_other', sessionDir: otherSessionDir, workDir: path.join(os.tmpdir(), 'some-other-project') };
        realFs.writeFileSync(path.join(kimiHome, 'session_index.jsonl'), `${JSON.stringify(line)}\n`);
        const { KimiAdapter } = await import('../../src/main/agent/adapters/kimi/kimi-adapter');
        const kimiSessionId = new KimiAdapter().runtime.sessionId;
        kimiCapability = { conversationStartsAtFirstPrompt: kimiSessionId?.conversationStartsAtFirstPrompt === true };
        const check = kimiSessionId?.storeEvidence;
        if (!check) throw new Error('Kimi declares no store evidence');
        const spawnedAt = new Date(Date.now() - 300_000);
        storeCheck = () => check({ cwd: projectFolder, spawnedAt, claimedSessionIds: new Set() });
      });

      afterEach(() => {
        if (originalKimiHome === undefined) delete process.env.KIMI_CODE_HOME;
        else process.env.KIMI_CODE_HOME = originalKimiHome;
        realFs.rmSync(kimiHome, { recursive: true, force: true });
        realFs.rmSync(projectFolder, { recursive: true, force: true });
      });

      // With nobody typing, only the adapter's declaration explains the missing id when the store
      // cannot say `absent` (a sibling's session in the folder reads `present`).
      it('sends nothing for one nobody typed into, whatever its store reads, since Kimi declares its conversation starts at the first prompt', async () => {
        const pastWindow = session({ resuming: false, ...event069, hasUserInput: false });
        noteSessionIdCaptureWindowPassed(pastWindow, async () => 'present', null, null, kimiCapability);
        reportSessionIdCaptureOutcome(pastWindow.id, atCeiling, 'running');
        await flushReportChain();
        expect(reportHandledError).not.toHaveBeenCalled();
      });

      it('sends nothing, since its store holds no session of its own', async () => {
        expect(await storeCheck()).toBe('absent');
        const pastWindow = session({ resuming: false, ...event069 });
        const storeChecks: Array<Promise<SessionIdStoreEvidence>> = [];
        noteSessionIdCaptureWindowPassed(pastWindow, () => {
          const answer = storeCheck();
          storeChecks.push(answer);
          return answer;
        }, null, null, kimiCapability);
        reportSessionIdCaptureOutcome(pastWindow.id, atCeiling, 'running');
        await vi.waitFor(() => expect(storeChecks.length).toBeGreaterThanOrEqual(2));
        await Promise.all(storeChecks);
        await flushReportChain();
        expect(reportHandledError).not.toHaveBeenCalled();
      });
    });

    // Sentry DESKTOP-6Z on 0.72.0: a Kimi Code 2.12.0 the board started, its opening prompt typed in
    // (`user_input=yes`, which Kangentic's own paste of a multi-line opening sets), no prompt seen,
    // still running at the ceiling with `id_store=absent` and `login=unknown`. With no current model
    // Kimi answers a prompt with "LLM not set, send /login to login" and makes no session. The real
    // Kimi checks run over a sandboxed KIMI_CODE_HOME.
    describe('a Kimi Code the board started and prompted', () => {
      const originalKimiHome = process.env.KIMI_CODE_HOME;
      const originalKimiModel = process.env.KIMI_MODEL_NAME;
      let kimiHome: string;
      const event072 = {
        agentName: 'kimi',
        agentCliVersion: '2.12.0',
        openingPrompt: 'typed',
        hasUserInput: true,
        agentRanAt: STARTED_AT_MS + 1_000,
        agentRanBy: 'synthetic_event',
      } as const satisfies Partial<ManagedSession>;

      beforeEach(() => {
        kimiHome = realFs.mkdtempSync(path.join(os.tmpdir(), 'launch-report-kimi-login-'));
        process.env.KIMI_CODE_HOME = kimiHome;
        delete process.env.KIMI_MODEL_NAME;
      });

      afterEach(() => {
        if (originalKimiHome === undefined) delete process.env.KIMI_CODE_HOME;
        else process.env.KIMI_CODE_HOME = originalKimiHome;
        if (originalKimiModel !== undefined) process.env.KIMI_MODEL_NAME = originalKimiModel;
        realFs.rmSync(kimiHome, { recursive: true, force: true });
      });

      /** The session at the ceiling, with the checks Kimi declares wired as session-manager wires them. */
      async function settleKimi(): Promise<void> {
        const { KimiAdapter } = await import('../../src/main/agent/adapters/kimi/kimi-adapter');
        const sessionId = new KimiAdapter().runtime.sessionId;
        const { storeEvidence, loginEvidence } = sessionId ?? {};
        if (!storeEvidence || !loginEvidence) throw new Error('Kimi declares no store or login evidence');
        const checks: Array<Promise<unknown>> = [];
        const held = <Answer>(answer: Promise<Answer>): Promise<Answer> => {
          checks.push(answer);
          return answer;
        };
        const pastWindow = session({ resuming: false, ...event072 });
        noteSessionIdCaptureWindowPassed(
          pastWindow,
          () => held(storeEvidence({ cwd: kimiHome, spawnedAt: new Date(STARTED_AT_MS), claimedSessionIds: new Set() })),
          () => held(loginEvidence({ cliPath: '/usr/bin/kimi', cliTarget: null, accountHome: null })),
          null,
          { conversationStartsAtFirstPrompt: sessionId?.conversationStartsAtFirstPrompt === true },
        );
        reportSessionIdCaptureOutcome(pastWindow.id, atCeiling, 'running');
        // The store is read at the window and again at the outcome, the login once.
        await vi.waitFor(() => expect(checks.length).toBeGreaterThanOrEqual(3));
        await Promise.all(checks);
        await flushReportChain();
      }

      it('sends nothing when it has no credential and no model', async () => {
        await settleKimi();
        expect(reportHandledError).not.toHaveBeenCalled();
      });

      it('still reports one that holds a credential, naming neither its file nor its model', async () => {
        realFs.mkdirSync(path.join(kimiHome, 'credentials'));
        realFs.writeFileSync(path.join(kimiHome, 'credentials', 'example-login.json'), '{}');
        realFs.writeFileSync(path.join(kimiHome, 'config.toml'), 'default_model = "example-model"\n');
        await settleKimi();
        expect(reportHandledError).toHaveBeenCalledTimes(1);
        const eventTags = reportHandledError.mock.calls[0][1];
        expect(eventTags).toMatchObject({ login: 'signed_in', id_store: 'absent', opening_prompt: 'typed', prompt_seen: 'no' });
        expect(JSON.stringify(reportHandledError.mock.calls[0].slice(1))).not.toMatch(/example-login|example-model|launch-report-kimi-login/);
      });
    });

    // Sentry DESKTOP-36 on 0.63.0: the same terminal, removed about 30 s in, read `present` from
    // the rollout of a Codex started 13 s later in the same folder, whose id that sibling captured.
    // The real Codex check runs over a sandboxed CODEX_HOME holding that rollout.
    describe('beside a later sibling\'s rollout in the same folder', () => {
      const siblingId = '88888888-8888-4888-8888-888888888888';
      const removedAt30s = { kind: 'never', settledBy: 'removed', settledAt: STARTED_AT_MS + 32_000, filesystemScan: 'empty' } as const;
      const event063 = {
        ...untouched,
        agentCliVersion: '0.170.0 (Codex CLI)',
        // A line the hooks wrote by the window, as the event's `hook_seen=yes` says. The rule reads no hook.
        agentHookLineAt: STARTED_AT_MS + 29_000,
        agentRanAt: STARTED_AT_MS + 1_000,
      } as const satisfies Partial<ManagedSession>;
      const originalCodexHome = process.env.CODEX_HOME;
      let codexHome: string;
      let projectFolder: string;
      let storeCheck: () => Promise<SessionIdStoreEvidence>;

      beforeEach(async () => {
        codexHome = realFs.mkdtempSync(path.join(os.tmpdir(), 'launch-report-codex-home-'));
        projectFolder = realFs.mkdtempSync(path.join(os.tmpdir(), 'launch-report-codex-project-'));
        process.env.CODEX_HOME = codexHome;
        const { CodexAdapter } = await import('../../src/main/agent/adapters/codex/codex-adapter');
        const { codexSessionsDirForToday } = await import('../../src/main/agent/adapters/codex/session-history-parser');
        const spawnedAt = new Date(Date.now() - 32_000);
        const rolloutFolder = codexSessionsDirForToday();
        realFs.mkdirSync(rolloutFolder, { recursive: true });
        const createdAt = new Date(spawnedAt.getTime() + 13_000).toISOString();
        const meta = { type: 'session_meta', payload: { id: siblingId, cwd: projectFolder.replace(/\\/g, '/'), timestamp: createdAt } };
        realFs.writeFileSync(path.join(rolloutFolder, `rollout-${createdAt.replace(/[:.]/g, '-')}-${siblingId}.jsonl`), `${JSON.stringify(meta)}\n`);
        const check = new CodexAdapter().runtime.sessionId?.storeEvidence;
        if (!check) throw new Error('Codex declares no store evidence');
        storeCheck = () => check({ cwd: projectFolder, spawnedAt, claimedSessionIds: new Set([siblingId]) });
      });

      afterEach(() => {
        if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = originalCodexHome;
        realFs.rmSync(codexHome, { recursive: true, force: true });
        realFs.rmSync(projectFolder, { recursive: true, force: true });
      });

      it('sends nothing for the terminal nobody typed into', async () => {
        const removed = session({ resuming: false, ...event063 });
        // Hold each store check's promise, so the test waits on the real fs check itself
        // rather than a fixed sleep that a slow disk could outlast.
        const storeChecks: Array<Promise<SessionIdStoreEvidence>> = [];
        const watchedStoreCheck = (): Promise<SessionIdStoreEvidence> => {
          const answer = storeCheck();
          storeChecks.push(answer);
          return answer;
        };
        noteSessionIdCaptureWindowPassed(removed, watchedStoreCheck, async () => 'signed_in');
        reportSessionIdCaptureOutcome(removed.id, removedAt30s, 'running');
        // Both the window's check and the settle's start on a microtask: wait until each has begun.
        await vi.waitFor(() => expect(storeChecks.length).toBeGreaterThanOrEqual(2));
        await Promise.all(storeChecks);
        await flushReportChain();
        expect(reportHandledError).not.toHaveBeenCalled();
      });

      // DESKTOP-36 on 0.65.0: the rollout in the folder was nobody's this run, so the real check
      // reads `present` for it. An untouched Command Terminal still had no conversation of its own.
      it('sends nothing for the untouched terminal when the rollout is nobody\'s, which the real check reads as present', async () => {
        const { CodexAdapter } = await import('../../src/main/agent/adapters/codex/codex-adapter');
        const check = new CodexAdapter().runtime.sessionId?.storeEvidence;
        if (!check) throw new Error('Codex declares no store evidence');
        const unclaimed = (): Promise<SessionIdStoreEvidence> => check({ cwd: projectFolder, spawnedAt: new Date(Date.now() - 32_000), claimedSessionIds: new Set() });
        expect(await unclaimed()).toBe('present');

        const removed = session({ resuming: false, ...event063 });
        const storeChecks: Array<Promise<SessionIdStoreEvidence>> = [];
        noteSessionIdCaptureWindowPassed(removed, () => {
          const answer = unclaimed();
          storeChecks.push(answer);
          return answer;
        }, async () => 'signed_in', null, codexCapability);
        reportSessionIdCaptureOutcome(removed.id, removedAt30s, null);
        await vi.waitFor(() => expect(storeChecks.length).toBeGreaterThanOrEqual(2));
        await Promise.all(storeChecks);
        await flushReportChain();
        expect(reportHandledError).not.toHaveBeenCalled();
      });

      it('still reports the same terminal once a prompt reached it', async () => {
        const typedInto = session({ resuming: false, ...event063, promptObservedAt: STARTED_AT_MS + 10_000 });
        noteSessionIdCaptureWindowPassed(typedInto, storeCheck, async () => 'signed_in');
        reportSessionIdCaptureOutcome(typedInto.id, removedAt30s, 'running');
        await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({
          start_path: 'command_terminal',
          opening_prompt: 'none',
          prompt_seen: 'yes',
          hook_seen: 'yes',
          login: 'signed_in',
          id_store: 'absent',
          settled_by: 'removed',
          agent_ran_for_s: '30-60',
        });
      });
    });

    it('leaves a late id to the late rule, which reads no store at the settle', async () => {
      const noRollout = vi.fn(async (): Promise<SessionIdStoreEvidence> => 'absent');
      const pastWindow = session({ resuming: false, ...untouched });
      noteSessionIdCaptureWindowPassed(pastWindow, noRollout);
      reportSessionIdCaptureOutcome(pastWindow.id, late, 'running');
      // A session started with no prompt waits two seconds for its first one before a late id is judged.
      await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1), { timeout: 5_000 });

      expect(noRollout).toHaveBeenCalledTimes(1);
      expect(reportHandledError.mock.calls[0][0]).toMatchObject({ name: 'AgentSessionIdCapturedLateError' });
    });
  });

  it('reads a store check that fails or hangs as unknown', async () => {
    await settle({ agentName: 'codex' }, never, async () => { throw new Error('EACCES /Users/dev/.codex'); });
    expect(reportHandledError.mock.calls[0][1]).toMatchObject({ id_store: 'unknown' });

    resetLaunchReports();
    reportHandledError.mockClear();
    vi.useFakeTimers();
    try {
      noteSessionIdCaptureWindowPassed(session({ agentName: 'codex' }), () => new Promise(() => undefined));
      reportSessionIdCaptureOutcome('session-1-long-id', never, null);
      await vi.advanceTimersByTimeAsync(2_000);
    } finally {
      vi.useRealTimers();
    }
    expect(reportHandledError.mock.calls[0][1]).toMatchObject({ id_store: 'unknown', session_status: 'removed' });
  });

  it('reports each kind once per agent per run, and a different agent still reports', async () => {
    await settle({ agentName: 'claude' }, never);
    reportHandledError.mockClear();
    noteSessionIdCaptureWindowPassed(session({ agentName: 'claude' }), null);
    reportSessionIdCaptureOutcome('session-1-long-id', never, null);
    await settle({ agentName: 'claude' }, late);
    reportHandledError.mockClear();
    await settle({ agentName: 'codex' }, never);

    expect(reportHandledError.mock.calls.map((call) => call[1].agent)).toEqual(['codex']);
  });

  it('vets the opening prompt and the id creation, so an unexpected string reports unknown', async () => {
    await settle({ agentName: 'codex', openingPrompt: '/Users/dev/x' as never, sessionIdCreation: '/Users/dev/y' as never }, never);

    const eventTags = reportHandledError.mock.calls[0][1];
    expect(eventTags).toMatchObject({ opening_prompt: 'unknown', create_chat: 'unknown' });
    expect(JSON.stringify(eventTags)).not.toContain('/Users/dev');
  });

  // Sentry DESKTOP-45: a Cursor session reached the window with no id, and the
  // report could not say whether `create-chat` failed, timed out, printed no id,
  // or was never asked. Each outcome is its own fixed tag.
  it.each(['ok', 'failed', 'timeout', 'no_id', 'aborted', 'not_asked'] as const)('sends the id creation outcome %s as its own tag', async (sessionIdCreation) => {
    await settle({ agentName: 'cursor', sessionIdCreation }, never);
    expect(reportHandledError.mock.calls[0][1]).toMatchObject({ create_chat: sessionIdCreation });
  });

  // `prompt_seen` is read when the outcome lands, not at the window: a prompt
  // typed after the window is the case that tells a conversation that never
  // existed (no prompt, nothing to resume) from one the capture missed.
  it('reads a prompt sent after the window as seen, on the never and the late report alike', async () => {
    const neverSession = session({ agentName: 'opencode', resuming: false });
    noteSessionIdCaptureWindowPassed(neverSession, null);
    neverSession.promptObservedAt = STARTED_AT_MS + 60_000;
    reportSessionIdCaptureOutcome(neverSession.id, never, 'running');
    await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
    expect(reportHandledError.mock.calls[0][1]).toMatchObject({ prompt_seen: 'yes' });

    const lateSession = session({ agentName: 'opencode', resuming: false, id: 'session-2-long-id' });
    noteSessionIdCaptureWindowPassed(lateSession, null);
    lateSession.promptObservedAt = STARTED_AT_MS + 60_000;
    reportSessionIdCaptureOutcome(lateSession.id, late, 'running');
    await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(2));
    expect(reportHandledError.mock.calls[1][1]).toMatchObject({ prompt_seen: 'yes' });
  });

  it('does not run the store check for an agent that already spent both kinds, and sends nothing later', async () => {
    await settle({ agentName: 'claude' }, never);
    await settle({ agentName: 'claude' }, late);
    // settle() returns once any report was sent, which the first one already was.
    await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(2));
    reportHandledError.mockClear();

    const storeCheck = vi.fn(async (): Promise<SessionIdStoreEvidence> => 'present');
    const anotherSession = session({ agentName: 'claude', id: 'session-2-long-id' });
    noteSessionIdCaptureWindowPassed(anotherSession, storeCheck);
    reportSessionIdCaptureOutcome(anotherSession.id, never, null);
    await flushReportChain();

    expect(storeCheck).not.toHaveBeenCalled();
    expect(reportHandledError).not.toHaveBeenCalled();
  });

  it('sends nothing for a kind the agent already spent, though the other kind still holds the session', async () => {
    await settle({ agentName: 'claude' }, never);
    reportHandledError.mockClear();

    const anotherSession = session({ agentName: 'claude', id: 'session-2-long-id' });
    noteSessionIdCaptureWindowPassed(anotherSession, null);
    reportSessionIdCaptureOutcome(anotherSession.id, never, null);
    await flushReportChain();

    expect(reportHandledError).not.toHaveBeenCalled();
  });

  // Sentry DESKTOP-4C on 0.65.0: Codex drew output, then ran no hook for a minute
  // or more, and the late report could not say what was on screen. A late id
  // arrives after the agent drew over it, so the output is read at the window.
  describe('a late id with what the window showed', () => {
    const lateByHook = { kind: 'late', capturedAfterMs: 95_000, capturedAt: STARTED_AT_MS + 95_000, capturedBy: 'hook', filesystemScan: 'empty' } as const;

    it('sends the class of the output read at the window', async () => {
      let reads = 0;
      const readOutput = async (): Promise<string> => {
        reads += 1;
        return reads === 1 ? 'zsh: command not found: codex\r\n' : 'the working screen, minutes later\r\n';
      };
      await settle({ agentName: 'codex', firstOutputAt: STARTED_AT_MS + 900, shell: '/bin/zsh' }, lateByHook, null, { readOutput });

      expect(reads).toBe(1);
      const [error, eventTags] = reportHandledError.mock.calls[0];
      expect((error as Error).name).toBe('AgentSessionIdCapturedLateError');
      expect(eventTags).toMatchObject({ captured_by: 'hook', output_class: 'command_not_found' });
    });

    it('says not_read for a session that had printed nothing by the window', async () => {
      await settle({ agentName: 'codex' }, lateByHook, null, {});
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ output_class: 'not_read' });
    });

    it('sends a working screen as other, with nothing of its text', async () => {
      const readOutput = async (): Promise<string> => 'Ready. Fixing the Acme invoice export now\r\n';
      await settle({ agentName: 'codex', firstOutputAt: STARTED_AT_MS + 900 }, lateByHook, null, { readOutput });
      const eventTags = reportHandledError.mock.calls[0][1];
      expect(eventTags).toMatchObject({ output_class: 'other' });
      expect(JSON.stringify(eventTags)).not.toContain('Acme');
    });

    it('sends nothing when the quit starts while the window\'s print is still being read, and keeps the agent\'s report', async () => {
      let answerFirst: (text: string) => void = () => undefined;
      const interrupted = session({ agentName: 'codex', resuming: false, firstOutputAt: STARTED_AT_MS + 900 });
      noteSessionIdCaptureWindowPassed(interrupted, null, null, null, { readOutput: () => new Promise<string>((resolve) => { answerFirst = resolve; }) });
      reportSessionIdCaptureOutcome(interrupted.id, lateByHook, 'running');
      // Past the evidence waits, so only the window's print is outstanding.
      await flushReportChain();
      expect(reportHandledError).not.toHaveBeenCalled();
      shuttingDown.value = true;
      answerFirst('the working screen, minutes later\r\n');
      await flushReportChain();
      expect(reportHandledError).not.toHaveBeenCalled();

      // The same flow with no quit does send, so the silence above is the quit's.
      shuttingDown.value = false;
      let answerSecond: (text: string) => void = () => undefined;
      const control = session({ agentName: 'codex', resuming: false, firstOutputAt: STARTED_AT_MS + 900, id: 'session-2-long-id' });
      noteSessionIdCaptureWindowPassed(control, null, null, null, { readOutput: () => new Promise<string>((resolve) => { answerSecond = resolve; }) });
      reportSessionIdCaptureOutcome(control.id, lateByHook, 'running');
      await flushReportChain();
      answerSecond('the working screen, minutes later\r\n');
      await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
    });

    // Sentry DESKTOP-4C on 0.67.0: a zsh ran the typed line 58 s after the spawn,
    // so the read at the 30 s window saw the shell still loading (`clear_shape=none`,
    // `other_from=unknown`) and the late report never looked at Codex's screen.
    describe('a shell that ran the typed line after the window', () => {
      const codex = new CodexAdapter();
      /** zsh still loading its profile: no echo of the typed line, no handoff clear. */
      const zshLoading = 'Last login: Wed Dec  2 12:52:41 on ttys004\r\n';
      /** zsh's echo of the typed line, its handoff clear, then Codex drawing and working. */
      const codexRunning = 'dev@mac project % clear; codex "fix the build"\r\n\x1b[H\x1b[2J\x1b[3JOpenAI Codex (v0.172.0)\r\n> Working on the build fix\r\n';
      /**
       * Hold a Codex session at the window, run its line at `lineAtMs`, and settle it
       * at `outcomeAtMs`: a late id by hook, or with `removed`, a removal with no id.
       */
      async function lateIdAfterLine(lineAtMs: number, outcomeAtMs = 150_000, removed = false): Promise<Record<string, string>> {
        const outcome: Parameters<typeof reportSessionIdCaptureOutcome>[1] = removed
          ? { kind: 'never', settledBy: 'removed', settledAt: STARTED_AT_MS + outcomeAtMs, filesystemScan: 'empty' }
          : { kind: 'late', capturedAfterMs: outcomeAtMs, capturedAt: STARTED_AT_MS + outcomeAtMs, capturedBy: 'hook', filesystemScan: 'empty' };
        vi.useFakeTimers();
        try {
          vi.setSystemTime(STARTED_AT_MS + 30_000);
          let screen = zshLoading;
          const held = session({ agentName: 'codex', agentParser: codex as unknown as AgentParser, resuming: false, firstOutputAt: STARTED_AT_MS + 900 });
          if (lineAtMs <= 30_000) {
            screen = codexRunning;
            held.agentOutputAt = STARTED_AT_MS + lineAtMs;
          }
          noteSessionIdCaptureWindowPassed(held, null, null, null, { readOutput: async () => screen });
          if (lineAtMs > 30_000) {
            await vi.advanceTimersByTimeAsync(lineAtMs - 30_000);
            screen = codexRunning;
            held.agentOutputAt = STARTED_AT_MS + lineAtMs;
            noteTypedLineRan(held);
          }
          await vi.advanceTimersByTimeAsync(STARTED_AT_MS + outcomeAtMs - Date.now());
          reportSessionIdCaptureOutcome(held.id, outcome, removed ? null : 'running');
          await vi.advanceTimersByTimeAsync(5_000);
          expect(reportHandledError).toHaveBeenCalledTimes(1);
          return reportHandledError.mock.calls[0][1] as Record<string, string>;
        } finally {
          vi.useRealTimers();
        }
      }

      it('reads the agent\'s output a capture window after the line ran, not the shell\'s at the window', async () => {
        const eventTags = await lateIdAfterLine(58_000);
        expect(eventTags).toMatchObject({ output_read: 'after_line', typed_line_s: '30-60', after_output_s: '60-300', output_class: 'other' });
        // The read saw the handoff and Codex after it, not a zsh still loading.
        expect(eventTags.clear_shape).not.toBe('none');
        expect(eventTags.other_from).not.toBe('unknown');
      });

      // A late id this soon after the line is on time by the agent's output and sends
      // nothing, so the case is a session removed with no id.
      it('reads at the outcome when it comes before a capture window has passed since the line', async () => {
        const eventTags = await lateIdAfterLine(80_000, 95_000, true);
        expect(eventTags).toMatchObject({ output_read: 'at_outcome', typed_line_s: '60-300', settled_by: 'removed' });
        expect(eventTags.clear_shape).not.toBe('none');
      });

      it('keeps the window read for a shell that ran the line before the window', async () => {
        const eventTags = await lateIdAfterLine(2_000);
        expect(eventTags).toMatchObject({ output_read: 'window', typed_line_s: '1-5' });
        expect(eventTags.clear_shape).not.toBe('none');
      });

      /** Codex 0.172.0's model migration notice, drawn a row at a time (`codex-startup-failure.test.ts`). */
      const migrationScreen = '\x1b[?1049h\x1b[2;3HCodex just got an upgrade. Introducing GPT New.\x1b[3;3H› 1. Try new model\x1b[4;3H  2. Use existing model\x1b[5;3Henter/esc confirm · ctrl + c quit';
      const lateAt150s = { kind: 'late', capturedAfterMs: 150_000, capturedAt: STARTED_AT_MS + 150_000, capturedBy: 'hook', filesystemScan: 'empty' } as const;
      const removedAt95s = { kind: 'never', settledBy: 'removed', settledAt: STARTED_AT_MS + 95_000, filesystemScan: 'empty' } as const;

      async function withFakeTimers(body: () => Promise<void>): Promise<void> {
        vi.useFakeTimers();
        try {
          await body();
        } finally {
          vi.useRealTimers();
        }
      }

      /** A Codex session held at the 30 s capture window, its output read once. */
      function holdAtWindow(readOutput: () => Promise<string>, overrides: Partial<ManagedSession> = {}): ManagedSession {
        vi.setSystemTime(STARTED_AT_MS + 30_000);
        const held = session({ agentName: 'codex', agentParser: codex as unknown as AgentParser, resuming: false, firstOutputAt: STARTED_AT_MS + 900, ...overrides });
        noteSessionIdCaptureWindowPassed(held, null, null, null, { readOutput });
        return held;
      }

      /** Move the clock to `lineAtMs` after the spawn, and say the shell ran the typed line then. */
      async function runLineAt(held: ManagedSession, lineAtMs: number): Promise<void> {
        await vi.advanceTimersByTimeAsync(STARTED_AT_MS + lineAtMs - Date.now());
        held.agentOutputAt = STARTED_AT_MS + lineAtMs;
        noteTypedLineRan(held);
      }

      describe('the timer of the read after the line', () => {
        it('reads once for a line noted twice, and again for none after it has read', async () => {
          await withFakeTimers(async () => {
            const readOutput = vi.fn(async () => codexRunning);
            const held = holdAtWindow(readOutput);
            await runLineAt(held, 58_000);
            noteTypedLineRan(held);
            await vi.advanceTimersByTimeAsync(31_000);
            // The window's read and one read after the line.
            expect(readOutput).toHaveBeenCalledTimes(2);
            noteTypedLineRan(held);
            await vi.advanceTimersByTimeAsync(31_000);
            expect(readOutput).toHaveBeenCalledTimes(2);
          });
        });

        it('is gone once the report settles through the quit', async () => {
          await withFakeTimers(async () => {
            const quitting = holdAtWindow(async () => codexRunning, { id: 'session-quit-long-id' });
            await vi.advanceTimersByTimeAsync(0);
            expect(vi.getTimerCount()).toBe(0);
            await runLineAt(quitting, 58_000);
            expect(vi.getTimerCount()).toBe(1);
            shuttingDown.value = true;
            reportSessionIdCaptureOutcome(quitting.id, lateAt150s, 'running');
            expect(vi.getTimerCount()).toBe(0);
          });
        });

        it('is gone once the report settles through the latch', async () => {
          await withFakeTimers(async () => {
            // A first late report spends the agent's kind, so the next settles at once.
            const first = holdAtWindow(async () => 'Ready.\r\n', { id: 'session-first-long-id' });
            reportSessionIdCaptureOutcome(first.id, lateAt150s, 'running');
            await vi.advanceTimersByTimeAsync(5_000);
            expect(reportHandledError).toHaveBeenCalledTimes(1);
            const latched = holdAtWindow(async () => codexRunning, { id: 'session-latched-long-id' });
            await vi.advanceTimersByTimeAsync(0);
            await runLineAt(latched, 60_000);
            expect(vi.getTimerCount()).toBe(1);
            reportSessionIdCaptureOutcome(latched.id, lateAt150s, 'running');
            expect(vi.getTimerCount()).toBe(0);
            await vi.advanceTimersByTimeAsync(5_000);
            expect(reportHandledError).toHaveBeenCalledTimes(1);
          });
        });

        it('is gone once the report settles as a death at start', async () => {
          await withFakeTimers(async () => {
            // It exited at the ceiling on its own, with no prompt.
            const died = holdAtWindow(async () => codexRunning, { id: 'session-died-long-id', status: 'exited', exitedAt: STARTED_AT_MS + 34_000 });
            await vi.advanceTimersByTimeAsync(0);
            await runLineAt(died, 62_000);
            expect(vi.getTimerCount()).toBe(1);
            reportSessionIdCaptureOutcome(
              died.id,
              { kind: 'never', settledBy: 'ceiling', settledAt: STARTED_AT_MS + 300_000, filesystemScan: 'empty' },
              'exited',
              () => async () => codexRunning,
            );
            expect(vi.getTimerCount()).toBe(0);
          });
        });

        it('is cancelled when a second report for the same session replaces the held one', async () => {
          await withFakeTimers(async () => {
            const readOutput = vi.fn(async () => codexRunning);
            const held = holdAtWindow(readOutput);
            await vi.advanceTimersByTimeAsync(0);
            await runLineAt(held, 58_000);
            expect(vi.getTimerCount()).toBe(1);
            noteSessionIdCaptureWindowPassed(held, null, null, null, { readOutput });
            // Past the new report's own `node` lookup timer, so only a left-over after-line timer remains.
            await vi.advanceTimersByTimeAsync(0);
            expect(vi.getTimerCount()).toBe(0);
          });
        });
      });

      // The prompt flag is read with the screen, so a prompt typed after the read does not
      // make a screen that waited look answered.
      describe('a screen read after the line, and the prompt at the moment of the read', () => {
        type PromptMoment = 'none' | 'before_read' | 'after_read';

        async function settleAfterLine(promptMoment: PromptMoment): Promise<void> {
          await withFakeTimers(async () => {
            let screen = zshLoading;
            const held = holdAtWindow(async () => screen);
            await vi.advanceTimersByTimeAsync(28_000);
            screen = migrationScreen;
            held.agentOutputAt = STARTED_AT_MS + 58_000;
            noteTypedLineRan(held);
            if (promptMoment === 'before_read') held.promptObservedAt = STARTED_AT_MS + 70_000;
            // The read after the line runs at 88 s.
            await vi.advanceTimersByTimeAsync(32_000);
            if (promptMoment === 'after_read') held.promptObservedAt = STARTED_AT_MS + 90_000;
            await vi.advanceTimersByTimeAsync(STARTED_AT_MS + 150_000 - Date.now());
            reportSessionIdCaptureOutcome(held.id, lateAt150s, 'running');
            await vi.advanceTimersByTimeAsync(5_000);
          });
        }

        it('sends nothing for a screen no prompt had reached', async () => {
          await settleAfterLine('none');
          expect(reportHandledError).not.toHaveBeenCalled();
          expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/waited on a model_migration screen/));
        });

        it('sends the screen a prompt had reached by the read', async () => {
          await settleAfterLine('before_read');
          expect(reportHandledError).toHaveBeenCalledTimes(1);
          expect(reportHandledError.mock.calls[0][1]).toMatchObject({ output_read: 'after_line', output_class: 'startup_screen', startup_screen: 'model_migration' });
        });

        it('sends nothing when the prompt came only after the read', async () => {
          await settleAfterLine('after_read');
          expect(reportHandledError).not.toHaveBeenCalled();
          expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/waited on a model_migration screen/));
        });
      });

      // A later read that finds no ring (the host restarted since) or cannot reach it
      // must not replace what the window saw with nothing.
      describe('a later read that comes back empty or fails', () => {
        const windowText = 'plain text the window saw\r\n';
        type LaterRead = 'empty' | 'rejects';

        function laterReader(laterRead: LaterRead): () => Promise<string> {
          let reads = 0;
          return async () => {
            reads += 1;
            if (reads === 1) return windowText;
            if (laterRead === 'empty') return '';
            throw new Error('the host is restarting');
          };
        }

        it.each<LaterRead>(['empty', 'rejects'])('keeps the window\'s print when the read after the line is %s', async (laterRead) => {
          await withFakeTimers(async () => {
            const held = holdAtWindow(laterReader(laterRead));
            await runLineAt(held, 58_000);
            await vi.advanceTimersByTimeAsync(STARTED_AT_MS + 150_000 - Date.now());
            reportSessionIdCaptureOutcome(held.id, lateAt150s, 'running');
            await vi.advanceTimersByTimeAsync(5_000);
          });
          expect(reportHandledError).toHaveBeenCalledTimes(1);
          const eventTags = reportHandledError.mock.calls[0][1] as Record<string, string>;
          expect(eventTags).toMatchObject({ output_read: 'window', output_class: 'other' });
        });

        it.each<LaterRead>(['empty', 'rejects'])('keeps the window\'s print when the read at the outcome is %s', async (laterRead) => {
          await withFakeTimers(async () => {
            const held = holdAtWindow(laterReader(laterRead));
            await runLineAt(held, 80_000);
            await vi.advanceTimersByTimeAsync(STARTED_AT_MS + 95_000 - Date.now());
            reportSessionIdCaptureOutcome(held.id, removedAt95s, null);
            await vi.advanceTimersByTimeAsync(5_000);
          });
          expect(reportHandledError).toHaveBeenCalledTimes(1);
          const eventTags = reportHandledError.mock.calls[0][1] as Record<string, string>;
          expect(eventTags).toMatchObject({ output_read: 'window', output_class: 'other', settled_by: 'removed' });
        });
      });

      describe('a line that did not run, or ran before the window', () => {
        it('arms no read for a line noted with no output from the shell, and the report keeps the window\'s read', async () => {
          await withFakeTimers(async () => {
            const readOutput = vi.fn(async () => 'plain text the window saw\r\n');
            const held = holdAtWindow(readOutput);
            await vi.advanceTimersByTimeAsync(0);
            noteTypedLineRan(held);
            expect(vi.getTimerCount()).toBe(0);
            await vi.advanceTimersByTimeAsync(STARTED_AT_MS + 150_000 - Date.now());
            reportSessionIdCaptureOutcome(held.id, lateAt150s, 'running');
            await vi.advanceTimersByTimeAsync(5_000);
            expect(readOutput).toHaveBeenCalledTimes(1);
          });
          expect(reportHandledError).toHaveBeenCalledTimes(1);
          expect(reportHandledError.mock.calls[0][1]).toMatchObject({ output_read: 'window', typed_line_s: 'not_run' });
        });

        it('arms no read when the line ran before the window', async () => {
          await withFakeTimers(async () => {
            const readOutput = vi.fn(async () => codexRunning);
            const held = holdAtWindow(readOutput, { agentOutputAt: STARTED_AT_MS + 2_000 });
            await vi.advanceTimersByTimeAsync(0);
            noteTypedLineRan(held);
            expect(vi.getTimerCount()).toBe(0);
            await vi.advanceTimersByTimeAsync(40_000);
            expect(readOutput).toHaveBeenCalledTimes(1);
          });
        });
      });
    });

    describe('behind a screen that waits on the user', () => {
      const codex = new CodexAdapter();
      /** Codex 0.172.0's model migration notice, drawn a row at a time (`codex-startup-failure.test.ts`). */
      const migrationScreen = '\x1b[?1049h\x1b[2;3HCodex just got an upgrade. Introducing GPT New.\x1b[3;3H› 1. Try new model\x1b[4;3H  2. Use existing model\x1b[5;3Henter/esc confirm · ctrl + c quit';
      const codexSession = { agentName: 'codex', agentParser: codex as unknown as AgentParser, firstOutputAt: STARTED_AT_MS + 900 };

      it('sends nothing for a late id behind a screen nothing of ours stops, and keeps the agent\'s report', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
          const pastWindow = session({ resuming: false, ...codexSession });
          noteSessionIdCaptureWindowPassed(pastWindow, null, null, null, { readOutput: async () => migrationScreen });
          reportSessionIdCaptureOutcome(pastWindow.id, lateByHook, 'running');
          await flushReportChain();
          expect(reportHandledError).not.toHaveBeenCalled();
          expect(warn).toHaveBeenCalledWith(expect.stringMatching(/waited on a model_migration screen/));

          // The drop spent no report: a late id with plain output still sends.
          await settle({ ...codexSession, id: 'session-2-long-id' }, lateByHook, null, { readOutput: async () => 'Ready.\r\n' });
          expect(reportHandledError.mock.calls[0][1]).toMatchObject({ agent: 'codex', output_class: 'other' });
        } finally {
          warn.mockRestore();
        }
      });

      // A late id is dropped behind the screen even when something was typed: the
      // typed input is only a reason to send a never-captured id.
      it.each([
        { label: 'a user typed', overrides: { hasUserInput: true } },
        { label: 'Kangentic typed a command', overrides: { hasSystemSubmit: true } },
      ])('sends nothing for a late id behind the screen when $label', async ({ overrides }) => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
          const typedPast = session({ resuming: false, ...codexSession, ...overrides });
          noteSessionIdCaptureWindowPassed(typedPast, null, null, null, { readOutput: async () => migrationScreen });
          reportSessionIdCaptureOutcome(typedPast.id, lateByHook, 'running');
          await flushReportChain();
          expect(reportHandledError).not.toHaveBeenCalled();
          expect(warn).toHaveBeenCalledWith(expect.stringMatching(/gave its session ID late .*waited on a model_migration screen/));
        } finally {
          warn.mockRestore();
        }
      });

      it('still sends one whose prompt had reached the agent by the window', async () => {
        await settle({ ...codexSession, promptObservedAt: STARTED_AT_MS + 2_000 }, lateByHook, null, { readOutput: async () => migrationScreen });
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ output_class: 'startup_screen', startup_screen: 'model_migration' });
      });

      // The usual order once the user answers the notice: the held prompt reaches
      // the agent after the window, before the report is decided.
      it('sends nothing when the held prompt reached the agent only after the window', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
          const answeredLate = session({ resuming: false, ...codexSession });
          noteSessionIdCaptureWindowPassed(answeredLate, null, null, null, { readOutput: async () => migrationScreen });
          answeredLate.promptObservedAt = STARTED_AT_MS + 90_000;
          reportSessionIdCaptureOutcome(answeredLate.id, lateByHook, 'running');
          await flushReportChain();
          expect(reportHandledError).not.toHaveBeenCalled();
          expect(warn).toHaveBeenCalledWith(expect.stringMatching(/waited on a model_migration screen/));
        } finally {
          warn.mockRestore();
        }
      });

      // Sentry DESKTOP-4C on 0.73.1: Codex confirmed it trusts Kangentic's hooks, so the
      // review that held the id listed the user's own hooks, which the user answered.
      describe('a hooks review', () => {
        const hooksReviewScreen = '\x1b[?1049h\x1b[2;3HHooks need review\x1b[3;3H2 hooks are new or changed.\x1b[4;3HHooks can run outside the sandbox after you trust them.\x1b[5;3H› 1. Review hooks\x1b[6;3H  2. Trust all and continue';
        const countedBehindScreen = (): unknown[][] => vi.mocked(trackEvent).mock.calls.filter(
          ([name, properties]) => name === 'app_error' && (properties as Record<string, unknown>).reason === 'id_behind_user_screen',
        );

        it('is counted once per agent and screen, and sends nothing, when Codex confirmed Kangentic\'s hooks', async () => {
          vi.mocked(trackEvent).mockClear();
          const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
          try {
            for (const id of ['session-hooks-1-long-id', 'session-hooks-2-long-id']) {
              const confirmed = session({ resuming: false, ...codexSession, id, hookTrust: 'confirmed' });
              noteSessionIdCaptureWindowPassed(confirmed, null, null, null, { readOutput: async () => hooksReviewScreen });
              reportSessionIdCaptureOutcome(confirmed.id, lateByHook, 'running');
              await flushReportChain();
            }
            expect(reportHandledError).not.toHaveBeenCalled();
            expect(warn).toHaveBeenCalledWith(expect.stringMatching(/waited on a hooks_review screen/));
            expect(countedBehindScreen()).toEqual([['app_error', {
              source: 'agent_session_id',
              message: 'An agent session id waited behind a startup screen its user answers',
              reason: 'id_behind_user_screen',
              agent: 'codex',
              startup_screen: 'hooks_review',
              platform: process.platform,
            }]]);
          } finally {
            warn.mockRestore();
          }
        });

        it('still sends when Codex did not confirm Kangentic\'s hooks, since our own trust did not take', async () => {
          vi.mocked(trackEvent).mockClear();
          await settle({ ...codexSession, hookTrust: 'not_confirmed' }, lateByHook, null, { readOutput: async () => hooksReviewScreen });
          expect(reportHandledError).toHaveBeenCalledTimes(1);
          expect(reportHandledError.mock.calls[0][1]).toMatchObject({ output_class: 'startup_screen', startup_screen: 'hooks_review' });
          expect(countedBehindScreen()).toEqual([]);
        });

        // Answering the screen lets the prompt and the id through together, which is also the
        // shape of a slow first turn. Counting it would hide that our own trust did not take.
        it('still sends when the prompt and the id came together once that screen was answered', async () => {
          const answered = session({ resuming: false, ...codexSession, openingPrompt: 'command_line', hookTrust: 'not_confirmed' });
          noteSessionIdCaptureWindowPassed(answered, null, null, null, { readOutput: async () => hooksReviewScreen });
          answered.promptObservedAt = lateByHook.capturedAt;
          reportSessionIdCaptureOutcome(answered.id, lateByHook, 'running');
          await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
          expect(reportHandledError.mock.calls[0][1]).toMatchObject({ after_prompt_s: '<1', startup_screen: 'hooks_review' });
        });

        // The prompt had gone through by the read, so the screen did not hold the id: not our trust failing.
        it('counts a late id that landed with its first prompt when the prompt was through before that screen was read', async () => {
          vi.mocked(trackEvent).mockClear();
          const throughAlready = session({ resuming: false, ...codexSession, openingPrompt: 'command_line', hookTrust: 'not_confirmed', promptObservedAt: lateByHook.capturedAt });
          noteSessionIdCaptureWindowPassed(throughAlready, null, null, null, { readOutput: async () => hooksReviewScreen });
          reportSessionIdCaptureOutcome(throughAlready.id, lateByHook, 'running');
          await vi.waitFor(() => expect(trackEvent).toHaveBeenCalledWith('app_error', expect.objectContaining({ reason: 'id_with_first_prompt' })));
          await flushReportChain();
          expect(reportHandledError).not.toHaveBeenCalled();
        });
      });

      it('still sends a Claude trust prompt, which Kangentic\'s own trust write exists to stop', async () => {
        const claude = new ClaudeAdapter();
        await settle(
          { agentName: 'claude', agentParser: claude as unknown as AgentParser, firstOutputAt: STARTED_AT_MS + 900 },
          lateByHook,
          null,
          { readOutput: async () => launchCaptures.bashTrustPromptExited },
        );
        expect(reportHandledError.mock.calls[0][1]).toMatchObject({ output_class: 'startup_screen', startup_screen: 'trust_prompt' });
      });
    });
  });

  // Sentry DESKTOP-36 on 0.66.0: a board Codex 0.172.0 with its prompt on the
  // command line drew its TUI, ran no hook for one to five minutes, nobody typed,
  // and it was suspended. The never-captured report past the minute said nothing
  // of the screen, so whether a startup screen held it could not be told.
  describe('a never-captured id with what the window showed', () => {
    const codex = new CodexAdapter();
    /** Codex 0.172.0's model migration notice, drawn a row at a time (`codex-startup-failure.test.ts`). */
    const migrationScreen = '\x1b[?1049h\x1b[2;3HCodex just got an upgrade. Introducing GPT New.\x1b[3;3H› 1. Try new model\x1b[4;3H  2. Use existing model\x1b[5;3Henter/esc confirm · ctrl + c quit';
    /** Codex's folder trust prompt, drawn a row at a time (`codex-startup-failure.test.ts`). */
    const trustScreen = '\x1b[?1049h\x1b[2;3HFolder access\x1b[3;3HC:\\Users\\dev\\repo\x1b[4;3HTrust this folder? Codex can read, edit, and run files\x1b[5;3Hhere, subject to your permission settings.\x1b[6;3H› 1. Trust and continue\x1b[7;3H  2. Quit';
    /** The event's facts: a board Codex, prompt on the command line, drawn and running, suspended. */
    const desktop36Session: Partial<ManagedSession> = {
      agentName: 'codex',
      agentCliVersion: '0.172.0 (Codex CLI)',
      agentParser: codex as unknown as AgentParser,
      resuming: false,
      openingPrompt: 'command_line',
      firstOutputAt: STARTED_AT_MS + 900,
      altScreenEnteredAt: STARTED_AT_MS + 1_200,
      agentRanAt: STARTED_AT_MS + 1_200,
      agentRanBy: 'alt_screen',
    };

    /** The session past the window, then its never-captured outcome, suspended with no store. */
    function settleNever(overrides: Partial<ManagedSession>, readOutput: (() => Promise<string>) | undefined): void {
      const pastWindow = session({ ...desktop36Session, ...overrides });
      noteSessionIdCaptureWindowPassed(pastWindow, async () => 'absent', null, null, readOutput ? { readOutput } : {});
      reportSessionIdCaptureOutcome(pastWindow.id, never, 'suspended');
    }

    it('sends nothing for one held at a screen nothing of ours stops, and keeps the agent\'s report', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      settleNever({}, async () => migrationScreen);
      await flushReportChain();
      expect(reportHandledError).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/gave no session ID .*waited on a model_migration screen/));

      // The drop spent no report: the next one with plain output still sends.
      settleNever({ id: 'session-2-long-id' }, async () => 'Ready.\r\n');
      await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ agent: 'codex', output_class: 'other' });
    });

    it('sends a screen Kangentic\'s own trust write exists to stop, and names it', async () => {
      settleNever({}, async () => trustScreen);
      await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
      const [error, eventTags] = reportHandledError.mock.calls[0];
      expect((error as Error).name).toBe('AgentSessionIdNotCapturedError');
      expect(eventTags).toMatchObject({
        settled_by: 'removed',
        session_status: 'suspended',
        opening_prompt: 'command_line',
        id_store: 'absent',
        output_class: 'startup_screen',
        startup_screen: 'trust_prompt',
      });
    });

    it('still sends one held at the migration screen when someone typed past it', async () => {
      settleNever({ hasUserInput: true }, async () => migrationScreen);
      await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ user_input: 'yes', output_class: 'startup_screen', startup_screen: 'model_migration' });
    });

    // A typed opening or a column's command reaches the screen as a key would.
    it('still sends one held at the migration screen when Kangentic typed a command into it', async () => {
      settleNever({ hasSystemSubmit: true }, async () => migrationScreen);
      await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ system_submit: 'yes', output_class: 'startup_screen', startup_screen: 'model_migration' });
    });

    it('sends nothing when the quit starts while the window\'s print is still being read', async () => {
      let answer: (text: string) => void = () => undefined;
      try {
        settleNever({}, () => new Promise<string>((resolve) => { answer = resolve; }));
        // Past the evidence waits, so only the window's print is outstanding.
        await flushReportChain();
        expect(reportHandledError).not.toHaveBeenCalled();
        shuttingDown.value = true;
        answer('Ready.\r\n');
        await flushReportChain();
        expect(reportHandledError).not.toHaveBeenCalled();
      } finally {
        shuttingDown.value = false;
      }

      // The same flow with no quit does send, so the silence above is the quit's.
      let answerControl: (text: string) => void = () => undefined;
      settleNever({ id: 'session-2-long-id' }, () => new Promise<string>((resolve) => { answerControl = resolve; }));
      answerControl('Ready.\r\n');
      await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
    });

    it('says not_read for a session that had printed nothing by the window', async () => {
      settleNever({}, undefined);
      await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ output_class: 'not_read' });
    });
  });

  it('sends nothing for a session never held at the window', async () => {
    reportSessionIdCaptureOutcome('no-such-session', never, null);
    await flushReportChain();
    expect(reportHandledError).not.toHaveBeenCalled();
  });

  it('sends nothing once the quit has started, and does not spend the agent\'s one report on it', async () => {
    shuttingDown.value = true;
    noteSessionIdCaptureWindowPassed(session(), null);
    reportSessionIdCaptureOutcome('session-1-long-id', never, null);
    await flushReportChain();
    expect(reportHandledError).not.toHaveBeenCalled();

    shuttingDown.value = false;
    await settle({}, never);
    expect(reportHandledError).toHaveBeenCalledTimes(1);
  });
});

describe('reportPreflightFailure', () => {
  const base = { cause: 'worktree', agent: 'claude', startPath: 'board' } as const;

  it('names the kind of error and its errno, which are fixed shapes', () => {
    const error = Object.assign(new TypeError('boom'), { code: 'EBUSY' });
    reportPreflightFailure({ ...base, error });

    expect(reportHandledError.mock.calls[0][1]).toMatchObject({ error_type: 'TypeError', errno: 'EBUSY', cause: 'worktree' });
  });

  it('leaves out a code or a name that carries text, since a branch is named after a task', () => {
    const error = Object.assign(new Error('boom'), { code: 'fix-acme-billing', name: 'fix: the Acme billing export' });
    reportPreflightFailure({ ...base, error });

    const eventTags = reportHandledError.mock.calls[0][1];
    expect(eventTags).not.toHaveProperty('errno');
    expect(eventTags).not.toHaveProperty('error_type');
    expect(JSON.stringify(eventTags)).not.toContain('Acme');
    expect(JSON.stringify(eventTags)).not.toContain('acme');
  });

  describe('a Post-Worktree Script failure (Sentry DESKTOP-3D could not tell an exit from a kill)', () => {
    const scriptBase = { ...base, cause: 'worktree_setup_script' } as const;
    const scriptFailure = (fields: Record<string, unknown>): WorktreeSetupScriptError => (
      new WorktreeSetupScriptError('init script failed', { cause: Object.assign(new Error('init script failed'), fields) })
    );

    // The 0.72.0 event answered it: script_exit=1, no signal, no timeout. The
    // project's own script failed, which the card already shows its user.
    it.each([
      ['the script error', (failure: Error) => failure],
      ['the wrapper a move throws', (failure: Error) => wrapWorktreeSetupError(failure)],
    ])('sends nothing for a script that exited non-zero by itself, counts it, and spends no report: %s', (_label, wrap) => {
      vi.mocked(trackEvent).mockClear();
      reportPreflightFailure({ ...scriptBase, error: wrap(scriptFailure({ exitCode: 1, timedOut: false })) });

      expect(reportHandledError).not.toHaveBeenCalled();
      expect(trackEvent).toHaveBeenCalledExactlyOnceWith('spawn_failed', { agent: 'claude', reason: 'worktree_setup_script' });

      reportPreflightFailure({ ...scriptBase, error: scriptFailure({ signal: 'SIGKILL', timedOut: false }) });
      expect(reportHandledError).toHaveBeenCalledTimes(1);
    });

    it('still sends a script whose shell could not be started', () => {
      reportPreflightFailure({ ...scriptBase, error: scriptFailure({ code: 'ENOENT' }) });

      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ error_type: 'WorktreeSetupScriptError', errno: 'ENOENT' });
    });

    it('names a script the timeout stopped', () => {
      reportPreflightFailure({ ...scriptBase, error: scriptFailure({ timedOut: true }) });

      const eventTags = reportHandledError.mock.calls[0][1];
      expect(eventTags).toMatchObject({ timed_out: 'yes' });
      expect(eventTags).not.toHaveProperty('script_exit');
    });

    it('names the signal that ended it, and only a signal\'s name', () => {
      reportPreflightFailure({ ...scriptBase, error: scriptFailure({ signal: 'SIGKILL', timedOut: false }) });
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ script_signal: 'SIGKILL', timed_out: 'no' });

      resetLaunchReports();
      reportHandledError.mockClear();
      reportPreflightFailure({ ...scriptBase, error: scriptFailure({ signal: 'killed by /Users/dev/hook' }) });
      expect(reportHandledError.mock.calls[0][1]).not.toHaveProperty('script_signal');
    });
  });

  it('files a start refused for a .cmd shim under a cause of its own, with why the shim gave up', () => {
    reportPreflightFailure({ ...base, cause: 'agent_start', error: new AgentBatchShimUnresolvedError({ gaveUp: 'node_path' }) });

    const [sent, eventTags, , fingerprint] = reportHandledError.mock.calls[0];
    expect(eventTags).toMatchObject({
      cause: 'batch_shim_unresolved',
      batch_shim: 'node_path',
      start_refused_reason: 'prompt-too-long',
      error_type: 'AgentBatchShimUnresolvedError',
    });
    expect((sent as Error).message).toBe('Agent launch failed: preflight (batch_shim_unresolved)');
    expect(fingerprint).toEqual(['agent-launch', 'preflight', 'batch_shim_unresolved']);
    expect(eventTags).not.toHaveProperty('batch_shim_shape');
    expect(eventTags).not.toHaveProperty('batch_shim_ps1');
  });

  it('names why a .cmd shim was refused, too_long by default and cmd_operator when given', () => {
    reportPreflightFailure({ ...base, cause: 'agent_start', error: new AgentBatchShimUnresolvedError({ gaveUp: 'node_path' }, 'cmd_operator') });
    expect(reportHandledError.mock.calls[0][1]).toMatchObject({ batch_shim_refused_for: 'cmd_operator' });

    resetLaunchReports();
    reportHandledError.mockClear();
    reportPreflightFailure({ ...base, cause: 'agent_start', error: new AgentBatchShimUnresolvedError({ gaveUp: 'node_path' }) });
    expect(reportHandledError.mock.calls[0][1]).toMatchObject({ batch_shim_refused_for: 'too_long' });
  });

  // Sentry DESKTOP-3Y on 0.72.0: `no_program_line` did not say what the launcher does instead.
  it('names how a launcher with no program line passes its arguments, what it starts and how long it is', () => {
    const detail = batchShimGiveUpDetailOf('C:\\tools\\codex.cmd', {
      readFile: () => '@echo off\r\npowershell -File codex.ps1 %1 %2\r\n',
      fileExists: () => true,
    });
    if (detail === null) throw new Error('the launcher should give up');
    reportPreflightFailure({ ...base, cause: 'agent_start', error: new AgentBatchShimUnresolvedError(detail, 'cmd_operator') });
    expect(reportHandledError.mock.calls[0][1]).toMatchObject({
      batch_shim: 'unparsed',
      batch_shim_shape: 'no_program_line',
      batch_shim_arguments: 'numbered',
      batch_shim_starts: 'powershell',
      batch_shim_lines: '1-9',
    });
  });

  // Sentry DESKTOP-3Y recurred as `unparsed`, which named no shape to support next.
  it('names the shape of a shim it could not parse', () => {
    reportPreflightFailure({ ...base, cause: 'agent_start', error: new AgentBatchShimUnresolvedError({ gaveUp: 'unparsed', shape: 'absolute_path' }) });
    expect(reportHandledError.mock.calls[0][1]).toMatchObject({ batch_shim: 'unparsed', batch_shim_shape: 'absolute_path' });
  });

  // DESKTOP-3Y again, on 0.64.0: `target_ps1` named none of the refusals behind it.
  it('names which refusal a .ps1 target was', () => {
    reportPreflightFailure({ ...base, cause: 'agent_start', error: new AgentBatchShimUnresolvedError({ gaveUp: 'target_ps1', ps1: 'program_missing' }) });
    expect(reportHandledError.mock.calls[0][1]).toMatchObject({ batch_shim: 'target_ps1', batch_shim_ps1: 'program_missing' });
  });

  // DESKTOP-3Y again, on 0.66.0: `own_variable` could not say which `SET` blocked the start.
  it('names the shape of a SET it could not carry, and whether it is PATH, never its name or value', () => {
    const shimPath = path.join(os.tmpdir(), 'shims', 'claude.cmd');
    const shim = [
      '@echo off',
      'if exist "%~dp0secret-proxy" (',
      '  set "PATH=%~dp0secret-proxy;%PATH%"',
      ')',
      'powershell -NoProfile -File "%~dp0claude.ps1" %*',
      '',
    ].join('\r\n');
    const detail = batchShimGiveUpDetailOf(shimPath, { readFile: () => shim, fileExists: () => true, environment: { PATH: 'C:\\Windows' } });
    expect(detail).not.toBeNull();
    reportPreflightFailure({ ...base, cause: 'agent_start', error: new AgentBatchShimUnresolvedError(detail ?? { gaveUp: 'unreadable' }) });

    const eventTags = reportHandledError.mock.calls[0][1] as Record<string, string>;
    expect(eventTags).toMatchObject({
      batch_shim: 'target_ps1',
      batch_shim_ps1: 'own_variable',
      batch_shim_variable: 'conditional',
      batch_shim_variable_name: 'path',
    });
    expect(JSON.stringify(reportHandledError.mock.calls[0])).not.toMatch(/secret-proxy|C:\\\\Windows/);
  });

  it('exposes the shape and PATH-ness of the SET a refusal was built from, and nothing when the detail has none', () => {
    const withVariable = new AgentBatchShimUnresolvedError({ gaveUp: 'target_ps1', ps1: 'own_variable', variable: 'conditional', variableName: 'path' });
    expect(withVariable.shimVariable).toBe('conditional');
    expect(withVariable.shimVariableName).toBe('path');

    const withoutVariable = new AgentBatchShimUnresolvedError({ gaveUp: 'target_ps1', ps1: 'no_program' });
    expect(withoutVariable.shimVariable).toBeUndefined();
    expect(withoutVariable.shimVariableName).toBeUndefined();
  });

  // DESKTOP-3Y again, on 0.72.0: `other` covered seven shapes. Each now reads its own fixed word,
  // read from a real shim through the reader, never the shim's text.
  it.each([
    ['set FOO=a^&b', 'caret_or_quote'],
    ['set FOO=1 | more', 'pipe'],
    ['set PATH=C:\\Program Files (x86)\\tools', 'paren_cut'],
    ['set FOO=1>nul', 'redirect'],
    ['set "%X%=1"', 'odd_name'],
    ['set PATH=', 'empty_value'],
    ['call set "FOO=1"', 'embedded_set'],
    ['set "dp0=D:\\other\\"', 'dp0_reassigned'],
  ])('names a SET written %s by its own word', (setLine, word) => {
    const shimPath = path.join(os.tmpdir(), 'shims', 'claude.cmd');
    const shim = ['@echo off', setLine, 'powershell -NoProfile -File "%~dp0claude.ps1" %*', ''].join('\r\n');
    const detail = batchShimGiveUpDetailOf(shimPath, { readFile: () => shim, fileExists: () => true, environment: { PATH: 'C:\\Windows' } });
    if (detail === null) throw new Error('the shim should give up');
    reportPreflightFailure({ ...base, cause: 'agent_start', error: new AgentBatchShimUnresolvedError(detail) });

    const eventTags = reportHandledError.mock.calls[0][1] as Record<string, string>;
    expect(eventTags).toMatchObject({ batch_shim: 'target_ps1', batch_shim_ps1: 'own_variable', batch_shim_variable: word });
    expect(JSON.stringify(reportHandledError.mock.calls[0])).not.toMatch(/Program Files|other\\\\|FOO/);
  });

  // DESKTOP-3Y on 0.72.0 read `agent=none`: a Resume on the project's default agent names none.
  it('names the agent the refused spawn was starting when its caller names none', () => {
    const error = new AgentBatchShimUnresolvedError({ gaveUp: 'unreadable' });
    error.agentName = 'claude';
    reportPreflightFailure({ ...base, agent: null, cause: 'agent_start', error });

    expect(reportHandledError.mock.calls[0][1]).toMatchObject({ agent: 'claude' });
  });

  it('prefers the agent the refusal names over the caller\'s when both are set', () => {
    const error = new AgentBatchShimUnresolvedError({ gaveUp: 'unreadable' });
    error.agentName = 'claude';
    reportPreflightFailure({ ...base, agent: 'codex', cause: 'agent_start', error });

    expect(reportHandledError.mock.calls[0][1]).toMatchObject({ agent: 'claude' });
  });

  it('keeps the caller\'s agent for a refusal that names none', () => {
    reportPreflightFailure({ ...base, agent: 'codex', cause: 'agent_start', error: new AgentBatchShimUnresolvedError({ gaveUp: 'unreadable' }) });
    expect(reportHandledError.mock.calls[0][1]).toMatchObject({ agent: 'codex' });
  });

  it('sends no variable tags for a shim whose give-up is not a SET', () => {
    reportPreflightFailure({ ...base, cause: 'agent_start', error: new AgentBatchShimUnresolvedError({ gaveUp: 'target_ps1', ps1: 'no_program' }) });
    expect(reportHandledError.mock.calls[0][1]).not.toHaveProperty('batch_shim_variable');
    expect(reportHandledError.mock.calls[0][1]).not.toHaveProperty('batch_shim_variable_name');
  });

  // Sentry DESKTOP-2P on 0.64.0: a start failed on a pty host request with no
  // answer, read `agent_start`, and could not say which request it waited on.
  describe('a pty host request that got no answer', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('files a timeout as host_timeout with the request, the timer lateness and the held line, after the stderr settles', async () => {
      // An exec through the host (the CLI version check, say), the shape DESKTOP-2P may have been.
      const error = new PtyHostTimeoutError('exec');
      noteTimeoutFacts(error, { method: 'exec', timerLateMs: 40_000, hostHeld: () => true, lateAnswer: null, execQueue: { atSend: 3, atTimeout: 7 } });
      reportPreflightFailure({ ...base, cause: 'agent_start', error });
      expect(reportHandledError).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(HOST_STDERR_SETTLE_MS);
      const [sent, eventTags, , fingerprint] = reportHandledError.mock.calls[0];
      expect(eventTags).toMatchObject({
        stage: 'preflight',
        cause: 'host_timeout',
        error_type: 'PtyHostTimeoutError',
        host_method: 'exec',
        timer_late: '30s+',
        exec_queue_at_send: '2-4',
        exec_queue_at_timeout: '5+',
        host_held: 'yes',
      });
      expect(eventTags).not.toHaveProperty('host_answered');
      expect((sent as Error).message).toBe('Agent launch failed: preflight (host_timeout)');
      expect(fingerprint).toEqual(['agent-launch', 'preflight', 'host_timeout']);
    });

    it('files a host that exited first as host_exited, at once, with no request tags', () => {
      reportPreflightFailure({ ...base, cause: 'agent_start', error: new PtyHostExitedError() });
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ cause: 'host_exited', error_type: 'PtyHostExitedError' });
      expect(reportHandledError.mock.calls[0][1]).not.toHaveProperty('host_method');
    });

    it('sends nothing for a timeout whose settle ends after the quit began', async () => {
      const error = new PtyHostTimeoutError('exec');
      noteTimeoutFacts(error, { method: 'exec', timerLateMs: 0, hostHeld: () => null, lateAnswer: null, execQueue: { atSend: 0, atTimeout: 0 } });
      reportPreflightFailure({ ...base, cause: 'agent_start', error });
      shuttingDown.value = true;
      await vi.advanceTimersByTimeAsync(HOST_STDERR_SETTLE_MS);
      expect(reportHandledError).not.toHaveBeenCalled();
      shuttingDown.value = false;
    });
  });

  it('sends a fixed message, never the text git wrote', () => {
    reportPreflightFailure({ ...base, error: new Error("fatal: cannot lock ref 'refs/heads/fix-acme-billing'") });

    const sent = reportHandledError.mock.calls[0][0] as Error;
    expect(sent.name).toBe('AgentLaunchPreflightError');
    expect(sent.message).toBe('Agent launch failed: preflight (worktree)');
    expect(sent.stack).not.toContain('acme');
  });

  it('reports a failure once when a caller catches it again after a rethrow', () => {
    const error = new Error('spawn broke');
    reportPreflightFailure({ ...base, cause: 'agent_start', error });
    reportPreflightFailure({ ...base, cause: 'auto_spawn', error });
    expect(reportHandledError).toHaveBeenCalledTimes(1);
  });

  it('reports a step that failed with a return value rather than a throw', () => {
    reportPreflightFailure({ ...base, error: null });

    expect(reportHandledError).toHaveBeenCalledTimes(1);
    expect((reportHandledError.mock.calls[0][0] as Error).name).toBe('AgentLaunchPreflightError');
  });

  it('does not count a start that was taken over', () => {
    reportPreflightFailure({ ...base, error: new DOMException('aborted', 'AbortError') });
    expect(reportHandledError).not.toHaveBeenCalled();
  });

  it('never throws, so a failed report cannot replace the failure it reports', () => {
    reportHandledError.mockImplementationOnce(() => { throw new Error('sentry is down'); });

    expect(() => reportPreflightFailure({ ...base, error: new Error('git failed') })).not.toThrow();
  });

  describe('a host request nobody answered (Sentry DESKTOP-4N)', () => {
    // What main holds: the link's rejection, flattened by the pty host's transport and rebuilt.
    const overTheWire = (error: Error): Error => fromPtyHostError(toPtyHostError(error));

    it('files nothing for a request the link was stopped under, bare or wrapped, and still counts it', () => {
      const stopped = overTheWire(new HostRequestUnansweredError('the link stopped', 'link_stopped'));
      reportPreflightFailure({ ...base, cause: 'worktree_other', error: stopped });
      reportPreflightFailure({ ...base, cause: 'worktree_other', error: new Error('could not make the worktree', { cause: overTheWire(new HostRequestUnansweredError('the link stopped', 'link_stopped')) }) });

      expect(reportHandledError).not.toHaveBeenCalled();
      expect(trackEvent).toHaveBeenCalledWith('spawn_failed', { agent: 'claude', reason: 'worktree_other' });
    });

    it('still files a request whose wait ran out, with the helper call and how long main waited', () => {
      const unanswered = overTheWire(new HostRequestUnansweredError('the host did not answer runCommand within 250 s', 'no_answer'));
      noteHostRequestWait(unanswered, { method: 'runCommand', waitedMs: 250_000 });
      reportPreflightFailure({ ...base, cause: 'worktree_other', error: unanswered });

      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({
        cause: 'worktree_other',
        error_type: 'HostRequestUnansweredError',
        errno: 'HOST_NO_ANSWER',
        host_method: 'runCommand',
        ran_for: '60-300',
      });
    });

    it('sends how long main waited but no host_method for a method name that is not a plain word', () => {
      const unanswered = overTheWire(new HostRequestUnansweredError('the host did not answer', 'no_answer'));
      noteHostRequestWait(unanswered, { method: 'bad method;1', waitedMs: 1_000 });
      reportPreflightFailure({ ...base, cause: 'worktree_other', error: unanswered });

      expect(reportHandledError).toHaveBeenCalledTimes(1);
      const eventTags = reportHandledError.mock.calls[0][1];
      expect(eventTags).toMatchObject({ errno: 'HOST_NO_ANSWER', ran_for: '1-5' });
      expect(eventTags).not.toHaveProperty('host_method');
      expect(JSON.stringify(eventTags)).not.toContain('bad method');
    });

    it('reads the call and the wait off a wrapper\'s cause, and sends no host text', () => {
      const unanswered = overTheWire(new HostRequestUnansweredError('the host did not answer runCommand within 250 s', 'no_answer'));
      noteHostRequestWait(unanswered, { method: 'runCommand', waitedMs: 400_000 });
      reportPreflightFailure({ ...base, cause: 'worktree_other', error: new Error('lab-box: could not make the worktree', { cause: unanswered }) });

      const eventTags = reportHandledError.mock.calls[0][1];
      expect(eventTags).toMatchObject({ host_method: 'runCommand', ran_for: '>300' });
      expect(JSON.stringify(eventTags)).not.toContain('lab-box');
    });

    // DESKTOP-4N on 0.69.0: a `pathPresence` sat out its 30 s while the link was reconnecting. No host
    // had the chance to answer, so it is the drop it was, not a slow host.
    it('files nothing for a request whose wait ran out while the link was down, bare or wrapped, and still counts it', () => {
      const down = overTheWire(new HostRequestUnansweredError('the link to the host was down while pathPresence waited 30 s for an answer', 'link_down'));
      noteHostRequestWait(down, { method: 'pathPresence', waitedMs: 30_000, linkState: 'down' });
      reportPreflightFailure({ ...base, cause: 'worktree_other', error: down });
      reportPreflightFailure({ ...base, cause: 'worktree_other', error: new Error('could not make the worktree', { cause: overTheWire(new HostRequestUnansweredError('the link was down', 'link_down')) }) });

      expect(reportHandledError).not.toHaveBeenCalled();
      expect(trackEvent).toHaveBeenCalledTimes(2);
      expect(trackEvent).toHaveBeenCalledWith('spawn_failed', { agent: 'claude', reason: 'worktree_other' });
    });

    it('sends the link state main heard over the wait with a request the host left unanswered', () => {
      const unanswered = overTheWire(new HostRequestUnansweredError('the host did not answer pathPresence within 30 s', 'no_answer'));
      noteHostRequestWait(unanswered, { method: 'pathPresence', waitedMs: 30_000, linkState: 'connected' });
      reportPreflightFailure({ ...base, cause: 'worktree_other', error: unanswered });

      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({
        errno: 'HOST_NO_ANSWER',
        host_method: 'pathPresence',
        link_state: 'connected',
      });
    });

    // Sentry DESKTOP-7F read `link_state=connected` and no more, so nothing said its answer had been sent and lost.
    it.each([
      ['a wait that ran out', 'no_answer', 'HOST_NO_ANSWER', { hostGap: 'no', hostTookRequest: 'yes' }, { host_gap: 'no', host_took_request: 'yes' }],
      ['an answer a drop lost', 'reply_lost', 'HOST_REPLY_LOST', { hostGap: 'yes', hostTookRequest: 'yes' }, { host_gap: 'yes', host_took_request: 'yes' }],
    ] as const)('files %s with whether a drop lost part of the stream and whether the host had the request', (_label, reason, errno, facts, sentTags) => {
      const unanswered = overTheWire(new HostRequestUnansweredError('the host did not answer readFile', reason, facts));
      noteHostRequestWait(unanswered, { method: 'readFile', waitedMs: 30_000, linkState: 'connected' });
      reportPreflightFailure({ ...base, cause: 'worktree_other', error: unanswered });

      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ errno, host_method: 'readFile', link_state: 'connected', ...sentTags });
    });

    it('sends neither fact unless it crosses as the fixed word it is', () => {
      const unanswered = overTheWire(Object.assign(new HostRequestUnansweredError('no answer', 'no_answer'), { hostGap: '/home/dev/acme', hostTookRequest: true }));
      noteHostRequestWait(unanswered, { method: 'readFile', waitedMs: 30_000 });
      reportPreflightFailure({ ...base, cause: 'worktree_other', error: unanswered });

      const tags = reportHandledError.mock.calls[0][1];
      expect(tags).not.toHaveProperty('host_gap');
      expect(tags).not.toHaveProperty('host_took_request');
    });

    it('sends no link_state tag when the wait was stamped without one', () => {
      const unanswered = overTheWire(new HostRequestUnansweredError('the host did not answer pathPresence within 30 s', 'no_answer'));
      noteHostRequestWait(unanswered, { method: 'pathPresence', waitedMs: 30_000 });
      reportPreflightFailure({ ...base, cause: 'worktree_other', error: unanswered });

      expect(reportHandledError).toHaveBeenCalledTimes(1);
      const tags = reportHandledError.mock.calls[0][1];
      expect(tags).toMatchObject({ errno: 'HOST_NO_ANSWER', host_method: 'pathPresence' });
      expect(tags).not.toHaveProperty('link_state');
    });
  });
});

describe('logLaunchStep', () => {
  it('logs the session, the step, and an agent and shell from fixed lists, nothing else', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const target = session({
      id: 'abcdef12-0000-0000-0000-000000000000',
      shell: '/Users/dev/bin/my-custom-shell',
      cwd: '/Users/dev/secret-project',
      launcherPath: '/Users/dev/secret-project/launch.sh',
    });

    logLaunchStep(target, 'first_output');

    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith('[AGENT-LAUNCH] session=abcdef12 step=first_output agent=claude shell=other');
  });
});

describe('preflightTagsOf', () => {
  it('needs no session', () => {
    expect(preflightTagsOf({ agent: 'codex', agentCliVersion: '0.163.0', startPath: 'phone' })).toEqual({
      agent: 'codex',
      agent_cli_version: '0.163.0',
      start_path: 'phone',
      attempt: '1',
    });
  });
});

// `other_from` finds the echoed typed line by the text a shell was typed (a literal in
// launch-output-class.ts, so a suite that stubs the builder still reads it). This is the
// line between that literal and what the spawn types.
describe('other_from reads the clear the spawn types', () => {
  it.each([
    ['bash', 'user@host:~$'],
    ['powershell', 'PS C:\\project>'],
    ['cmd.exe', 'C:\\project>'],
  ])('%s', (shell, prompt) => {
    const typedLine = `${buildSpawnClearPrelude(shell)}claude --flag`;
    // cmd's `$P$G` prompt has no space after it.
    const drawn = shell === 'cmd.exe' ? prompt : `${prompt} `;
    const raw = `${drawn}${typedLine}\r\n\x1b[H\x1b[2J\x1b[3Jprinted by the agent\r\n${drawn}`;
    expect(otherFromOf(raw)).toBe('agent_exited');
  });
});
