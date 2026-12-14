/**
 * What a blocked start tells Sentry. Git writes branch names into its errors, and
 * a branch is named after a task, so the event says which step failed and nothing
 * git said. A dirty tree or a branch in use is the user's to resolve and stays
 * out, or one repository's state would fill the issue stream. Without this a
 * worktree failure on any of the eleven `notifySpawnBlocked` paths is a toast and
 * nothing else.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const reportHandledError = vi.hoisted(() => vi.fn());
const trackEvent = vi.hoisted(() => vi.fn());
const shuttingDown = vi.hoisted(() => ({ value: false }));

vi.mock('electron', () => ({ app: { getPath: () => '/mock', isPackaged: false } }));
vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledError }));
vi.mock('../../src/main/analytics/analytics', () => ({ trackEvent }));
vi.mock('../../src/main/shutdown-state', () => ({ isShuttingDown: () => shuttingDown.value }));

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BranchCheckoutBlockedError, ensureTaskWorktree, notifySpawnBlocked } from '../../src/main/ipc/helpers/task-git';
import { reportMoveSpawnFailure } from '../../src/main/ipc/helpers/spawn-failure';
import { wrapWorktreeSetupError } from '../../src/main/ipc/helpers/worktree-setup-error';
import { GitDirectoryMissingError } from '../../src/main/git/git-client';
import {
  GitUserStateError,
  PROJECT_FOLDER_MISSING_MESSAGE,
  ProjectFolderMissingError,
  StaleWorktreeDirectoryError,
  isRepositoryStateRefusal,
  projectFolderMissingOr,
} from '../../src/main/git/worktree-errors';
import { DEFAULT_CONFIG } from '../../src/shared/types';
import { isRemoteLinkRefusal, reportPreflightFailure, resetLaunchReports } from '../../src/main/pty/agent-launch-report';
import { AgentCwdMissingError } from '../../src/main/pty/spawn/pty-spawn';
import { AgentCommandTooLongError } from '../../src/main/pty/spawn/agent-start-refused';
import { HostUnreachableError } from '../../src/main/remote/link/host-unreachable-error';
import { isUserConfigurationError } from '../../src/shared/error-reporting/user-configuration-error';
import { EXPECTED_FAILURE_NAMES, isReported } from '../../src/main/analytics/handled-report';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { Task } from '../../src/shared/types';

const BRANCH_TEXT = "fatal: cannot lock ref 'refs/heads/fix-acme-billing-export'";

function makeContext(destroyed = false): { context: IpcContext; send: ReturnType<typeof vi.fn> } {
  const send = vi.fn();
  const context = {
    mainWindow: { isDestroyed: () => destroyed, webContents: { send } },
    currentProjectId: 'project-1',
  } as unknown as IpcContext;
  return { context, send };
}

const task = { id: 'task-1', title: 'Fix Acme billing', agent: 'claude', agent_override: null } as unknown as Task;

describe('notifySpawnBlocked', () => {
  beforeEach(() => {
    reportHandledError.mockClear();
    shuttingDown.value = false;
    resetLaunchReports();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reports a git failure under its step, with none of what git said', () => {
    const { context, send } = makeContext();
    notifySpawnBlocked(context, task, 'worktree', new Error(BRANCH_TEXT), 'project-1');

    expect(reportHandledError).toHaveBeenCalledTimes(1);
    const [error, tags] = reportHandledError.mock.calls[0];
    expect((error as Error).name).toBe('AgentLaunchPreflightError');
    expect(tags).toMatchObject({ stage: 'preflight', cause: 'worktree_ref_lock', agent: 'claude', start_path: 'board' });
    const sent = JSON.stringify([(error as Error).message, tags]);
    expect(sent).not.toContain('acme');
    expect(sent).not.toContain('Acme');
    expect(sent).not.toContain('refs/heads');
    // The user still sees it.
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('names the start path it was given', () => {
    const { context } = makeContext();
    notifySpawnBlocked(context, task, 'checkout', new Error(BRANCH_TEXT), 'project-1', 'phone');
    expect(reportHandledError.mock.calls[0][1]).toMatchObject({ cause: 'checkout', start_path: 'phone' });
  });

  it('gives a folder that would not clear its own issue, since it can be our own leak', () => {
    const { context } = makeContext();
    notifySpawnBlocked(context, task, 'worktree', new StaleWorktreeDirectoryError('Cannot create worktree: stale'), 'project-1');
    expect(reportHandledError.mock.calls[0][1]).toMatchObject({ cause: 'stale_directory', error_type: 'StaleWorktreeDirectoryError' });
  });

  it.each([
    ['a dirty tree', new GitUserStateError("Cannot switch to branch 'x': you have uncommitted changes.")],
    ['a branch in use', new GitUserStateError("fatal: 'x' is already checked out at '/mock/other'")],
    ['a blocked checkout', new BranchCheckoutBlockedError('/mock/project', 'task-2', 'Other task')],
  ])('hands %s to the filter as its own type, and tells the user', (_label, error) => {
    const { context, send } = makeContext();
    notifySpawnBlocked(context, task, 'checkout', error, 'project-1');
    // The filter itself runs for real in launch-user-setup-exclusion.test.ts.
    expect(isUserConfigurationError(reportHandledError.mock.calls[0][0])).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('leaves the agent step to the catch that reported it', () => {
    const { context } = makeContext();
    notifySpawnBlocked(context, task, 'agent', new Error('spawn failed'), 'project-1');
    expect(reportHandledError).not.toHaveBeenCalled();
  });

  it('reports a failure with no window to tell', () => {
    const { context, send } = makeContext(true);
    notifySpawnBlocked(context, task, 'worktree', new Error(BRANCH_TEXT), 'project-1');
    expect(reportHandledError).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });

  it('sends nothing during a quit, whose git failures are the quit itself', () => {
    shuttingDown.value = true;
    const { context } = makeContext();
    notifySpawnBlocked(context, task, 'worktree', new Error(BRANCH_TEXT), 'project-1');
    expect(reportHandledError).not.toHaveBeenCalled();
  });

  it('does not count an abort as a failure', () => {
    const { context } = makeContext();
    notifySpawnBlocked(context, task, 'worktree', new DOMException('aborted', 'AbortError'), 'project-1');
    expect(reportHandledError).not.toHaveBeenCalled();
  });
});

// Sentry DESKTOP-4N: a move whose project folder was gone (moved, deleted, a drive
// not connected) built a WorktreeManager on it, and gitAt's missing-folder error
// went out as `AgentLaunchPreflightError (worktree_other)`.
describe('a start whose project folder is gone', () => {
  let goneProjectPath: string;

  function startContext(): IpcContext {
    return {
      currentProjectPath: null,
      configManager: { getEffectiveConfig: () => DEFAULT_CONFIG },
      boardConfigManager: { getDefaultBaseBranchForPath: () => undefined },
      projectRepo: { list: () => [] },
      mainWindow: { isDestroyed: () => false, webContents: { send: vi.fn() } },
    } as unknown as IpcContext;
  }

  const taskRepository = {
    getById: () => task,
    update: vi.fn(),
    recordWorktree: vi.fn(),
    setWorktreeSkipReason: vi.fn(),
    recoverLegacyWorktreeFolder: () => null,
  };

  beforeEach(() => {
    reportHandledError.mockClear();
    trackEvent.mockClear();
    resetLaunchReports();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    // A real folder, then removed: the start meets what the user's machine had.
    goneProjectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-gone-project-'));
    fs.rmSync(goneProjectPath, { recursive: true, force: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('refuses the start with a sentence that says so, counts it, and sends no event', async () => {
    const failure = await ensureTaskWorktree(startContext(), { ...task } as Task, taskRepository as never, goneProjectPath)
      .then(() => null, (error: unknown) => error);

    expect(failure).toBeInstanceOf(ProjectFolderMissingError);
    expect((failure as Error).message).toBe(PROJECT_FOLDER_MISSING_MESSAGE);

    // A move wraps the failure, then reports it (`handleTaskMove`'s catch).
    reportMoveSpawnFailure(task, wrapWorktreeSetupError(failure));

    expect(trackEvent).toHaveBeenCalledWith('spawn_failed', { agent: 'claude', reason: 'project_folder_missing' });
    // The filter drops it by type (it runs for real in launch-user-setup-exclusion.test.ts).
    expect(reportHandledError).toHaveBeenCalledTimes(1);
    expect(isUserConfigurationError(reportHandledError.mock.calls[0][0])).toBe(true);
    expect(reportHandledError.mock.calls[0][1]).toMatchObject({ cause: 'project_folder_missing', error_type: 'ProjectFolderMissingError' });
  });

  it('keeps reporting a folder git was refused, which is not "moved, deleted, or unplugged"', () => {
    const denied = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    const missing = new GitDirectoryMissingError({ cause: denied });
    expect(projectFolderMissingOr(missing)).toBe(missing);
    expect(projectFolderMissingOr(new GitDirectoryMissingError())).toBeInstanceOf(ProjectFolderMissingError);
    const unrelated = new Error('spawn failed');
    expect(projectFolderMissingOr(unrelated)).toBe(unrelated);
  });
});

describe('a refused agent start', () => {
  beforeEach(() => {
    reportHandledError.mockClear();
    trackEvent.mockClear();
    resetLaunchReports();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Sentry DESKTOP-2P: the path is redacted, so without this tag a gone
  // worktree and a gone project folder sent the same event.
  it.each([
    ['a gone worktree', '/Users/dev/acme/.kangentic/worktrees/1003', 'worktree-missing'],
    ['a gone project folder', '/Users/dev/acme', 'folder-missing'],
    ['a gone worktree on a Windows path', 'C:\\Users\\dev\\acme\\.kangentic\\worktrees\\1003', 'worktree-missing'],
  ])('names %s by its fixed reason, and no path', (_label, cwd, reason) => {
    reportPreflightFailure({ cause: 'agent_start', error: new AgentCwdMissingError(cwd), agent: 'claude', startPath: 'board' });

    expect(reportHandledError).toHaveBeenCalledTimes(1);
    const [error, tags] = reportHandledError.mock.calls[0];
    expect(tags).toMatchObject({ cause: 'agent_start', error_type: 'AgentCwdMissingError', start_refused_reason: reason });
    const sent = JSON.stringify([(error as Error).message, tags]);
    expect(sent).not.toContain('acme');
    // Neither home-directory spelling, with either separator (JSON doubles a backslash).
    expect(sent).not.toContain('/Users/dev');
    expect(sent).not.toContain('Users\\\\dev');
    expect(sent).not.toContain('Users\\dev');
  });

  // Sentry DESKTOP-3Z: a prompt too long for its shell is refused by design and
  // the card says so. It is no defect, so it sends nothing on any path.
  it('sends nothing for a prompt too long for its shell, and counts it', () => {
    const error = new AgentCommandTooLongError();
    reportPreflightFailure({ cause: 'resume', error, agent: 'opencode', startPath: 'board' });

    expect(reportHandledError).not.toHaveBeenCalled();
    expect(trackEvent).toHaveBeenCalledWith('spawn_failed', { agent: 'opencode', reason: 'resume' });
    expect(isReported(error)).toBe(true);
  });

  it('does not count a too-long refusal its caller already counted', () => {
    reportPreflightFailure({ cause: 'agent_start', error: new AgentCommandTooLongError(), agent: 'claude', startPath: 'board', alreadyCounted: true });
    expect(trackEvent).not.toHaveBeenCalled();
  });

  it('spends no key on a too-long refusal, so a real failure after it on the same path still reports', () => {
    reportPreflightFailure({ cause: 'resume', error: new AgentCommandTooLongError(), agent: 'opencode', startPath: 'board' });
    reportPreflightFailure({ cause: 'resume', error: new Error('spawn failed'), agent: 'opencode', startPath: 'board' });

    expect(reportHandledError).toHaveBeenCalledTimes(1);
    expect(reportHandledError.mock.calls[0][1]).toMatchObject({ cause: 'resume', agent: 'opencode', error_type: 'Error' });
  });

  // Sentry DESKTOP-4V: a Command Terminal start ran after an update's install began
  // the quit, and the spawn's own refusal went out as a preflight defect.
  it('counts and sends nothing for a start the quit refused, and spends no key', () => {
    shuttingDown.value = true;
    try {
      const error = new Error('Cannot spawn session during shutdown');
      reportPreflightFailure({ cause: 'command_terminal', error, agent: 'claude', startPath: 'command_terminal' });

      expect(reportHandledError).not.toHaveBeenCalled();
      expect(trackEvent).not.toHaveBeenCalled();
      expect(isReported(error)).toBe(true);
    } finally {
      shuttingDown.value = false;
    }
    reportPreflightFailure({ cause: 'command_terminal', error: new Error('spawn failed'), agent: 'claude', startPath: 'command_terminal' });
    expect(reportHandledError).toHaveBeenCalledTimes(1);
  });

  // The quit outranks every other classification: a too-long refusal that lands
  // during shutdown is the quit's own noise, so it is not counted as a failed start.
  it('counts nothing for a too-long refusal that lands during the quit', () => {
    shuttingDown.value = true;
    try {
      const error = new AgentCommandTooLongError();
      reportPreflightFailure({ cause: 'resume', error, agent: 'opencode', startPath: 'board' });

      expect(trackEvent).not.toHaveBeenCalled();
      expect(reportHandledError).not.toHaveBeenCalled();
      expect(isReported(error)).toBe(true);
    } finally {
      shuttingDown.value = false;
    }
  });

  // Sentry DESKTOP-4N: an open in the first seconds after launch asked a host whose
  // link did not exist yet, and the refusal went out renamed as a preflight defect.
  describe('a host whose link is not up', () => {
    const unreachable = (): HostUnreachableError => new HostUnreachableError('host-a', 'Lab box is not connected.');

    it.each([
      ['bare', unreachable],
      ['as the cause of a plain Error', () => new Error('Cannot create worktree', { cause: unreachable() })],
    ])('sends nothing for one %s, and counts it', (_label, makeError) => {
      const error = makeError();
      reportPreflightFailure({ cause: 'worktree_other', error, agent: 'claude', startPath: 'open' });

      expect(reportHandledError).not.toHaveBeenCalled();
      expect(trackEvent).toHaveBeenCalledWith('spawn_failed', { agent: 'claude', reason: 'worktree_other' });
      expect(isReported(error)).toBe(true);
    });

    it('counts one failure once, though the resume and the notice both report it', () => {
      const error = unreachable();
      reportPreflightFailure({ cause: 'worktree_other', error, agent: 'claude', startPath: 'open' });
      reportPreflightFailure({ cause: 'worktree_other', error, agent: 'claude', startPath: 'open' });
      expect(trackEvent).toHaveBeenCalledTimes(1);
    });

    it('spends no key, so a real failure after it on the same path still reports', () => {
      reportPreflightFailure({ cause: 'worktree_other', error: unreachable(), agent: 'claude', startPath: 'open' });
      reportPreflightFailure({ cause: 'worktree_other', error: new Error('git said no'), agent: 'claude', startPath: 'open' });

      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(reportHandledError.mock.calls[0][1]).toMatchObject({ cause: 'worktree_other', error_type: 'Error' });
    });

    it('does not count a refusal its caller already counted, and still sends nothing', () => {
      const error = unreachable();
      reportPreflightFailure({ cause: 'worktree_other', error, agent: 'claude', startPath: 'open', alreadyCounted: true });

      expect(trackEvent).not.toHaveBeenCalled();
      expect(reportHandledError).not.toHaveBeenCalled();
      expect(isReported(error)).toBe(true);
    });

    it('counts and sends nothing while shutting down, since a quit takes the links down under a start', () => {
      shuttingDown.value = true;
      try {
        const error = unreachable();
        reportPreflightFailure({ cause: 'worktree_other', error, agent: 'claude', startPath: 'open' });

        expect(trackEvent).not.toHaveBeenCalled();
        expect(reportHandledError).not.toHaveBeenCalled();
        expect(isReported(error)).toBe(true);
      } finally {
        shuttingDown.value = false;
      }
    });

    describe('isRemoteLinkRefusal', () => {
      const namedError = (name: string, options?: { cause?: unknown }): Error => {
        const error = new Error('refused', options);
        error.name = name;
        return error;
      };
      const selfCaused = (): Error => {
        const error = new Error('loop');
        (error as Error & { cause?: unknown }).cause = error;
        return error;
      };

      it.each([
        ['an UnsupportedOnHostError', () => namedError('UnsupportedOnHostError'), true],
        ['a HostUnreachableError as the cause of a plain Error', () => new Error('wrapper', { cause: namedError('HostUnreachableError') }), true],
        [
          'a refusal two levels down',
          () => new Error('outer', { cause: new Error('middle', { cause: namedError('HostUnreachableError') }) }),
          false,
        ],
        [
          'a host request whose wait ran out while the link was down',
          () => Object.assign(namedError('HostRequestUnansweredError'), { code: 'HOST_LINK_DOWN' }),
          true,
        ],
        [
          'a host request whose wait ran out on a link that was up',
          () => Object.assign(namedError('HostRequestUnansweredError'), { code: 'HOST_NO_ANSWER' }),
          false,
        ],
        ['an Error whose cause is itself', selfCaused, false],
        ['null', () => null, false],
        ['undefined', () => undefined, false],
        ['a plain Error', () => new Error('git said no'), false],
      ])('is %s -> %s', (_label, makeError, expected) => {
        expect(isRemoteLinkRefusal(makeError())).toBe(expected);
      });

      it('has both of its names in EXPECTED_FAILURE_NAMES, so every other reporter skips a refusal too', () => {
        expect(EXPECTED_FAILURE_NAMES.has('HostUnreachableError')).toBe(true);
        expect(EXPECTED_FAILURE_NAMES.has('UnsupportedOnHostError')).toBe(true);
      });
    });
  });

  it('sends no reason for an error that is not a refusal', () => {
    reportPreflightFailure({ cause: 'agent_start', error: new Error('spawn failed'), agent: 'claude', startPath: 'board' });
    expect(reportHandledError.mock.calls[0][1]).not.toHaveProperty('start_refused_reason');
  });
});

describe('worktree errors', () => {
  it('types the repository state as the user\'s, and a stuck folder as ours to see', () => {
    expect(isUserConfigurationError(new GitUserStateError('x'))).toBe(true);
    expect(isUserConfigurationError(new StaleWorktreeDirectoryError('x'))).toBe(false);
  });

  it('keeps the message and the cause', () => {
    const cause = new Error('git said so');
    const error = new GitUserStateError('Cannot create worktree', { cause });
    expect(error.message).toBe('Cannot create worktree');
    expect(error.cause).toBe(cause);
  });

  it.each([
    ["fatal: 'feature/x' is already checked out at '/mock/other'", true],
    ["fatal: 'feature/x' is already used by worktree at '/mock/other'", true],
    // Ours: the folder is Kangentic's, and we checked the branch was not there.
    ["fatal: a branch named 'feature/x' already exists", false],
    ["fatal: '/mock/worktrees/1' already exists", false],
    ['fatal: unable to access remote', false],
    ['error: could not lock config file', false],
  ])('reads %j as %s', (message, expected) => {
    expect(isRepositoryStateRefusal(message)).toBe(expected);
  });
});
