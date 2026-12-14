/**
 * The Artifacts view sends without waiting (#1370), so main can be asked for a
 * second delivery while the first still waits on its agent to start. Two pastes
 * at once would mix in the agent's prompt.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const held = vi.hoisted(() => ({ messages: [] as string[] }));
// No project database is open, so a guide's delivery is kept in memory only.
vi.mock('../../src/main/db/database', () => ({ getProjectDb: () => ({}), getExistingProjectDb: () => null }));
vi.mock('../../src/main/db/repositories/sent-session-message-repository', () => ({
  SentSessionMessageRepository: class { listHeldForTask(): [] { return []; } },
}));
vi.mock('../../src/main/held-messages/held-messages', () => ({
  holdTaskMessage: (_context: unknown, input: { message: string }) => {
    held.messages.push(input.message);
    return { status: 'held' };
  },
}));
beforeEach(() => { held.messages.length = 0; });
// Only a project the test marks as remote answers with a git runner; every other path keeps the real answer.
const remote = vi.hoisted(() => ({ isRemote: false }));
vi.mock('../../src/main/git/remote-git', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/main/git/remote-git')>();
  return {
    ...original,
    remoteGitRunnerFor: (projectPath: string) => (remote.isRemote ? ({} as ReturnType<typeof original.remoteGitRunnerFor>) : original.remoteGitRunnerFor(projectPath)),
  };
});
beforeEach(() => { remote.isRemote = false; });

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach } from 'vitest';
import { RefusalError } from '../../src/shared/error-reporting/refusal';
import { PasteSubmitError } from '../../src/main/pty/terminal-submit';
import { buildVersionFor, noteBuildSave } from '../../src/main/artifacts/local/artifact-builds';
import { sendArtifactMessage, type ArtifactDeliveryScope } from '../../src/main/artifacts/local/artifact-delivery';
import { briefInFirstMessage, DESIGN_AGENT_REMINDER } from '../../src/main/artifacts/design-agent-prompt';
import { DEFAULT_DESIGN_GUIDE } from '../../src/shared/artifacts/design-guide';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { LocalArtifact } from '../../src/shared/types';

const artifact: LocalArtifact = {
  id: 'artifact-1', taskId: 'task-1', name: 'Pricing page', kind: 'page', original: null,
  versions: [{ number: 1, savedAt: '2026-01-01T00:00:00.000Z', bytes: 10 }], nextVersion: 2,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
};

const notes = (text: string) => ({ kind: 'notes', artifactId: 'artifact-1', version: 1, notes: [{ number: 1, text, board: null }] });

/** Settings > Artifacts' design guide as the rigs' config holds it: null is the default. */
const config = { designGuide: null as string | null };
beforeEach(() => { config.designGuide = null; });

function rig(submit: (payload: string) => Promise<void>) {
  const pasted: string[] = [];
  const context = {
    configManager: { load: () => ({ artifacts: { designGuide: config.designGuide } }) },
    sessionManager: { getSessionAgentName: () => undefined, getSession: () => undefined, getSessionCommandCwd: () => undefined },
    terminalSubmit: {
      submitContent: async (_sessionId: string, payload: string) => {
        pasted.push(payload);
        await submit(payload);
      },
    },
  } as unknown as IpcContext;
  return { pasted, context };
}

function scopeFor(taskId: string, designAgentSession: () => Promise<string | null>): ArtifactDeliveryScope {
  return {
    projectId: 'project-1', projectPath: 'project', taskId, designAgentSession,
    store: { get: async () => artifact, addPendingPrompt: async () => {}, dropPendingPrompt: async () => {} } as unknown as ArtifactDeliveryScope['store'],
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((resolveWith, rejectWith) => { resolve = resolveWith; reject = rejectWith; });
  return { promise, resolve, reject };
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** The task's own agent, with no Design agent set. */
function taskAgentRig(agentLeft: boolean) {
  const { pasted, context } = rig(() => Promise.resolve());
  const retired: string[] = [];
  Object.assign(context.sessionManager, {
    findLiveSessionByTaskId: () => (retired.length === 0 ? { id: 'session-1' } : undefined),
    isWritable: () => retired.length === 0,
    hasAgentLeft: async () => agentLeft,
    retireAgentlessSession: (sessionId: string) => { retired.push(sessionId); },
  });
  return { pasted, context, retired };
}

describe('a message for the task agent', () => {
  it('is pasted into the agent while it runs', async () => {
    const { pasted, context, retired } = taskAgentRig(false);
    await sendArtifactMessage(context, scopeFor('task-1', () => Promise.resolve(null)), notes('bluer'));
    expect(pasted).toHaveLength(1);
    expect(retired).toEqual([]);
  });

  it('is held, never run in the shell the agent left, once the agent has exited', async () => {
    const { pasted, context, retired } = taskAgentRig(true);
    const result = await sendArtifactMessage(context, scopeFor('task-1', () => Promise.resolve(null)), notes('bluer'));
    expect(result).toEqual({ outcome: 'held', sessionId: null });
    expect(held.messages).toHaveLength(1);
    expect(pasted).toEqual([]);
    expect(retired).toEqual(['session-1']);
  });
});

describe('the design guide', () => {
  const guided = (payload: string) => payload.includes('<design_guide>');

  it('reaches the task\'s own agent once, then again only after the owner changes it', async () => {
    const { pasted, context } = taskAgentRig(false);
    const scope = scopeFor('task-guide', () => Promise.resolve(null));
    Object.assign(context.sessionManager, { findLiveSessionByTaskId: () => ({ id: 'session-guide' }) });
    await sendArtifactMessage(context, scope, notes('first'));
    await sendArtifactMessage(context, scope, notes('second'));
    config.designGuide = 'Draw every option side by side on one board.';
    await sendArtifactMessage(context, scope, notes('third'));
    expect(pasted.map(guided)).toEqual([true, false, true]);
    expect(pasted[0]).toContain(DEFAULT_DESIGN_GUIDE.split('\n')[0]);
    expect(pasted[2]).toContain('Draw every option side by side on one board.');
  });

  it('is sent again after a paste that failed, since the agent never read it', async () => {
    const { pasted, context } = rig((payload) => (payload.includes('lost') ? Promise.reject(new Error('the terminal closed')) : Promise.resolve()));
    const scope = scopeFor('task-guide-lost', () => Promise.resolve('session-guide-lost'));
    await expect(sendArtifactMessage(context, scope, notes('lost'))).rejects.toThrow();
    await sendArtifactMessage(context, scope, notes('kept'));
    expect(pasted.map(guided)).toEqual([true, true]);
  });

  it('opens a held message, the next agent\'s first', async () => {
    const { context } = taskAgentRig(true);
    await sendArtifactMessage(context, scopeFor('task-guide-held', () => Promise.resolve(null)), notes('bluer'));
    expect(held.messages.map(guided)).toEqual([true]);
  });

  it('is sent again once the terminal moves to a new conversation, as a /clear does', async () => {
    const { pasted, context } = rig(() => Promise.resolve());
    const conversation = { id: 'conversation-a' };
    Object.assign(context.sessionManager, { getSession: () => ({ agentSessionId: conversation.id }) });
    const scope = scopeFor('task-guide-clear', () => Promise.resolve('session-clear'));
    await sendArtifactMessage(context, scope, notes('first'));
    await sendArtifactMessage(context, scope, notes('second'));
    conversation.id = 'conversation-b';
    await sendArtifactMessage(context, scope, notes('third'));
    expect(pasted.map(guided)).toEqual([true, false, true]);
  });

});

describe('what the view sends, checked', () => {
  it('floors a fractional version, so the message never names v1.5', async () => {
    const { pasted, context } = rig(() => Promise.resolve());
    await sendArtifactMessage(context, scopeFor('task-version', () => Promise.resolve('session-v')), { ...notes('bluer'), version: 1.5 });
    expect(pasted[0]).toContain('version="1"');
    expect(pasted[0]).not.toContain('1.5');
  });
});

describe('the capture the view sends', () => {
  const sessionId = '0a1b2c3d-0000-4000-8000-000000000001';
  const capturePngBase64 = Buffer.from('png-bytes').toString('base64');
  let projectPath: string;
  const capturesOf = () => path.join(projectPath, '.kangentic', 'sessions', sessionId, 'captures');

  beforeEach(() => { projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-delivery-capture-')); });
  afterEach(() => { fs.rmSync(projectPath, { recursive: true, force: true, maxRetries: 3 }); });

  const scopeInProject = (taskId: string): ArtifactDeliveryScope => ({ ...scopeFor(taskId, () => Promise.resolve(sessionId)), projectPath });

  it('is written beside the session\'s captures and named to the agent by its path', async () => {
    const { pasted, context } = rig(() => Promise.resolve());
    await sendArtifactMessage(context, scopeInProject('task-capture'), { ...notes('bluer'), capturePngBase64 });
    const files = fs.readdirSync(capturesOf());
    expect(files).toHaveLength(1);
    expect(fs.readFileSync(path.join(capturesOf(), files[0]))).toEqual(Buffer.from('png-bytes'));
    expect(pasted[0]).toContain(`.kangentic/sessions/${sessionId}/captures/${files[0]}`);
  });

  it('is left out for a remote project, whose agent is on a host this file is not on', async () => {
    remote.isRemote = true;
    const { pasted, context } = rig(() => Promise.resolve());
    await sendArtifactMessage(context, scopeInProject('task-capture-remote'), { ...notes('bluer'), capturePngBase64 });
    expect(fs.existsSync(capturesOf())).toBe(false);
    expect(pasted[0]).not.toContain('captures/');
  });

  it('is removed again when the paste fails', async () => {
    const { context } = rig(() => Promise.reject(new Error('the terminal closed')));
    await expect(sendArtifactMessage(context, scopeInProject('task-capture-lost'), { ...notes('lost'), capturePngBase64 })).rejects.toThrow('the terminal closed');
    expect(fs.readdirSync(capturesOf())).toEqual([]);
  });
});

describe('a paste the agent did not take', () => {
  const failing = (error: Error) => rig(() => Promise.reject(error));

  it('tells the owner why, in the Browser pane\'s words, as a refusal', async () => {
    const cases: Array<[PasteSubmitError, string]> = [
      [new PasteSubmitError('timeout', 'paste-engine: timed out'), 'Paste timed out - the agent may be busy. Try again.'],
      [new PasteSubmitError('no-submission-evidence', 'paste-engine: no evidence'), 'Paste landed but Enter did not submit. Press Enter in the terminal to submit.'],
      [new PasteSubmitError('no-submission-evidence', 'paste-engine: bracketed-paste mode went off'), 'Agent has a permission prompt or modal open. Resolve it in the terminal, then send again.'],
      [new PasteSubmitError('aborted', 'paste-engine: aborted'), 'Paste was cancelled.'],
    ];
    for (const [error, text] of cases) {
      const { context } = failing(error);
      const caught = await sendArtifactMessage(context, scopeFor('task-paste-error', () => Promise.resolve('session-pe')), notes('lost')).catch((thrown: unknown) => thrown);
      expect(caught).toBeInstanceOf(RefusalError);
      expect((caught as RefusalError).message).toBe(text);
    }
  });
});

describe('artifact delivery order', () => {
  it('pastes one send at a time, in the order they were asked for', async () => {
    const started = deferred<string>();
    const firstPaste = deferred<void>();
    const { pasted, context } = rig((payload) => (payload.includes('first') ? firstPaste.promise : Promise.resolve()));
    const scope = scopeFor('task-1', () => started.promise);
    const first = sendArtifactMessage(context, scope, notes('first'));
    const second = sendArtifactMessage(context, scope, notes('second'));
    await settle();
    expect(pasted).toHaveLength(0);

    started.resolve('session-1');
    await settle();
    expect(pasted).toHaveLength(1);
    expect(pasted[0]).toContain('first');

    firstPaste.resolve();
    await expect(first).resolves.toEqual({ outcome: 'sent', sessionId: 'session-1' });
    await expect(second).resolves.toEqual({ outcome: 'sent', sessionId: 'session-1' });
    expect(pasted[1]).toContain('second');
  });

  it('tells a Design agent its whole job in the first message that reaches it, then one line', async () => {
    const { pasted, context } = rig((payload) => (payload.includes('lost') ? Promise.reject(new Error('the terminal closed')) : Promise.resolve()));
    const scope = scopeFor('task-brief', () => Promise.resolve('session-brief'));
    briefInFirstMessage('session-brief');
    await expect(sendArtifactMessage(context, scope, notes('lost'))).rejects.toThrow();
    await sendArtifactMessage(context, scope, notes('first'));
    await sendArtifactMessage(context, scope, notes('second'));
    expect(pasted.map((payload) => payload.includes('You are the Design agent for this task.'))).toEqual([true, true, false]);
    expect(pasted[2]).toContain(DESIGN_AGENT_REMINDER);
    // The owner's own words still open the message, so a column that reads them matches.
    expect(pasted.map((payload) => payload.split('\n')[0])).toEqual(['lost', 'first', 'second']);
  });

  it('keeps the notes as the next version\'s prompt before they are pasted, and takes them back when the paste fails', async () => {
    const steps: string[] = [];
    const { context } = rig((payload) => {
      steps.push('paste');
      return payload.includes('lost') ? Promise.reject(new Error('the terminal closed')) : Promise.resolve();
    });
    const scope = scopeFor('task-1', () => Promise.resolve('session-1'));
    scope.store.addPendingPrompt = async (_taskId, _artifactId, kept) => { steps.push(`keep ${kept.join()}`); };
    scope.store.dropPendingPrompt = async (_taskId, _artifactId, dropped) => { steps.push(`drop ${dropped.join()}`); };
    await sendArtifactMessage(context, scope, notes('bluer'));
    await expect(sendArtifactMessage(context, scope, notes('lost'))).rejects.toThrow();
    expect(steps).toEqual(['keep bluer', 'paste', 'keep lost', 'paste', 'drop lost']);
  });

  it('fixes the version the notes are on before they are pasted, so a fast answer never overwrites it', async () => {
    const turn = { sessionId: 'session-1', turnStartedAt: 1000 };
    noteBuildSave('project-1', 'task-1', 'artifact-1', turn, 1);
    const replacedByAnswer: Array<number | undefined> = [];
    // The agent saves its answer while main still waits for the paste to be confirmed.
    const { context } = rig(async () => { replacedByAnswer.push(buildVersionFor('project-1', 'task-1', 'artifact-1', turn)); });
    await sendArtifactMessage(context, scopeFor('task-1', () => Promise.resolve('session-1')), notes('bluer'));
    expect(replacedByAnswer).toEqual([undefined]);
  });

  it('sends the next one after one that failed, and never waits on another task', async () => {
    const stuck = deferred<string>();
    const { pasted, context } = rig(() => Promise.resolve());
    const starts = [stuck.promise, Promise.resolve('session-1')];
    const scope = scopeFor('task-1', () => starts.shift() ?? Promise.resolve('session-1'));
    const first = sendArtifactMessage(context, scope, notes('first'));
    const second = sendArtifactMessage(context, scope, notes('second'));
    await sendArtifactMessage(context, scopeFor('task-2', () => Promise.resolve('session-2')), notes('other task'));
    expect(pasted).toHaveLength(1);

    stuck.reject(new Error('no agent'));
    await expect(first).rejects.toThrow('no agent');
    await expect(second).resolves.toEqual({ outcome: 'sent', sessionId: 'session-1' });
    expect(pasted[1]).toContain('second');
  });
});
