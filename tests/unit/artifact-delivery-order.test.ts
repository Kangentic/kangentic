/**
 * The Artifacts view sends without waiting (#1370), so main can be asked for a
 * second delivery while the first still waits on its agent to start. Two pastes
 * at once would mix in the agent's prompt.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface HoldCall { message: string; sentToSession?: string }
interface HandOverCall { projectId: string; taskId: string; sentToSession?: string }
const held = vi.hoisted(() => ({
  messages: [] as string[],
  inputs: [] as HoldCall[],
  handedOver: [] as HandOverCall[],
  /** The messages the task already holds, as the log lists them. */
  alreadyHeld: [] as string[],
  /** The held rows a delivery under way has claimed, by id. */
  claimedRowIds: new Set<string>(),
}));
/** The id the log gives the row a hold writes, and the id of an already held message at an index. */
const FRESH_HELD_ROW_ID = 'fresh-held-row';
const alreadyHeldRowId = (index: number): string => `already-held-row-${index}`;
// No project database is open, so a guide's delivery is kept in memory only.
vi.mock('../../src/main/db/database', () => ({ getProjectDb: () => ({}), getExistingProjectDb: () => null }));
vi.mock('../../src/main/db/repositories/sent-session-message-repository', () => ({
  SentSessionMessageRepository: class {
    listHeldForTask(): Array<{ id: string; message: string }> {
      return held.alreadyHeld.map((message, index) => ({ id: `already-held-row-${index}`, message }));
    }
  },
}));
vi.mock('../../src/main/held-messages/held-messages', () => ({
  holdTaskMessage: (_context: unknown, input: HoldCall) => {
    held.messages.push(input.message);
    held.inputs.push(input);
    return { status: 'held', rowId: 'fresh-held-row' };
  },
  handOverHeldMessages: (_context: unknown, input: HandOverCall) => { held.handedOver.push(input); },
  isHeldRowClaimed: (_taskId: string, rowId: string) => held.claimedRowIds.has(rowId),
}));
beforeEach(() => {
  held.messages.length = 0;
  held.inputs.length = 0;
  held.handedOver.length = 0;
  held.alreadyHeld.length = 0;
  held.claimedRowIds.clear();
});
// Only a project the test marks as remote is on a host; every other path keeps the real answer.
const remote = vi.hoisted(() => ({ isRemote: false, copied: [] as string[], failure: null as string | null }));
vi.mock('../../src/main/remote/host-paths', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/main/remote/host-paths')>();
  return {
    ...original,
    agentPathsForProjectPath: (projectPath: string) => (remote.isRemote
      ? { hostId: 'host-1', toAgent: (localPath: string) => `/srv/app/${localPath.split(/[\\/]/).pop()}` } as ReturnType<typeof original.agentPathsForProjectPath>
      : original.agentPathsForProjectPath(projectPath)),
  };
});
vi.mock('../../src/main/remote/host-attachments', () => ({
  copyAttachmentsToHost: async (_projectPath: string, localPaths: string[]) => {
    remote.copied.push(...localPaths);
    const reason = remote.failure;
    return reason ? localPaths.map((localPath) => ({ hostPath: `/srv/app/${localPath.split(/[\\/]/).pop()}`, reason })) : [];
  },
}));
beforeEach(() => { remote.isRemote = false; remote.copied.length = 0; remote.failure = null; });
// The served-build line (#1495): undefined keeps the real answer, a string or null stands in for it,
// and the calls say what the senders asked it about.
const serveLine = vi.hoisted(() => ({
  answer: undefined as string | null | undefined,
  asked: [] as Array<{ projectPath: string | null | undefined; taskId: string }>,
}));
vi.mock('../../src/main/design-serve/design-serve', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/main/design-serve/design-serve')>();
  return {
    ...original,
    designServeLineFor: (projectPath: string | null | undefined, taskId: string) => {
      serveLine.asked.push({ projectPath, taskId });
      return serveLine.answer === undefined ? original.designServeLineFor(projectPath, taskId) : Promise.resolve(serveLine.answer);
    },
  };
});
beforeEach(() => { serveLine.answer = undefined; serveLine.asked.length = 0; });
// The task's Design agent, as the send from its own agent finds it (#1449): whether Settings names
// one, the session a start answers with, and the column its task sits in.
const designAgent = vi.hoisted(() => ({
  isSet: true,
  session: (): Promise<string | null> => Promise.resolve('design-session'),
  startedBy: [] as string[],
  laneRole: null as string | null,
  /** Whether a start of the task's Design agent is on its way. */
  starting: false,
}));
vi.mock('../../src/main/artifacts/design-agent', () => ({
  designAgentIsSet: () => designAgent.isSet,
  designAgentIsUp: () => false,
  designAgentStarting: () => designAgent.starting,
  liveDesignAgentSessionId: () => null,
  designAgentSessionFor: (_context: unknown, _projectId: string, _taskId: string, startedBy: string) => {
    designAgent.startedBy.push(startedBy);
    return designAgent.session();
  },
}));
vi.mock('../../src/main/ipc/helpers/project-repos', () => ({
  getProjectRepos: () => ({
    tasks: { getById: (taskId: string) => ({ id: taskId, display_id: 7, swimlane_id: 'lane-1' }) },
    swimlanes: { getById: () => ({ role: designAgent.laneRole }) },
  }),
}));
beforeEach(() => {
  designAgent.isSet = true;
  designAgent.session = () => Promise.resolve('design-session');
  designAgent.startedBy.length = 0;
  designAgent.laneRole = null;
  designAgent.starting = false;
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach } from 'vitest';
import { RefusalError } from '../../src/shared/error-reporting/refusal';
import { PasteSubmitError } from '../../src/main/pty/terminal-submit';
import { pastedImageTempDir } from '../../src/main/ipc/helpers/clipboard-image';
import { buildVersionFor, noteBuildSave } from '../../src/main/artifacts/local/artifact-builds';
import { canvasManifestFile } from '../../src/main/artifacts/local/canvas-manifest-file';
import { localArtifactFs } from '../../src/main/artifacts/local/artifact-fs';
import { writeDesignKit } from '../../src/main/artifacts/local/design-kit';
import { DESIGN_KIT_FOLDER } from '../../src/main/artifacts/local/kit-folders';
import { deliveryInFlight, inDeliveryOrder, sendArtifactMessage, type ArtifactDeliveryScope } from '../../src/main/artifacts/local/artifact-delivery';
import { briefInFirstMessage, DESIGN_AGENT_REMINDER } from '../../src/main/artifacts/design-agent-prompt';
import { designAgentGateway } from '../../src/main/artifacts/design-agent-send';
import { DESIGN_SEND_REFUSALS } from '../../src/main/artifacts/design-roles';
import { DEFAULT_DESIGN_GUIDE } from '../../src/shared/artifacts/design-guide';
import { setActiveArtifactAnswerTurns, type ArtifactAnswerTurns } from '../../src/main/artifacts/local/artifact-answer-turns';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import { noteIdOf } from '../../src/main/artifacts/design-note-id';
import type { DesignGuideChange, LocalArtifact } from '../../src/shared/types';

const artifact: LocalArtifact = {
  id: 'artifact-1', taskId: 'task-1', name: 'Pricing page', kind: 'page', original: null,
  versions: [{ number: 1, savedAt: '2026-01-01T00:00:00.000Z', bytes: 10 }], nextVersion: 2,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
};

const notes = (text: string) => ({ kind: 'notes', artifactId: 'artifact-1', version: 1, notes: [{ number: 1, text, board: null }] });

/** The owner's design guide changes as the rigs' config holds them. */
const config = { designGuideChanges: [] as DesignGuideChange[] };
beforeEach(() => { config.designGuideChanges = []; });

function rig(submit: (payload: string) => Promise<void>) {
  const pasted: string[] = [];
  const context = {
    configManager: { load: () => ({ artifacts: { designGuideChanges: config.designGuideChanges } }) },
    // No project row, so no design kit line: the brief tests read the guide and the sender's words.
    projectRepo: { getById: () => undefined },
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
    store: {
      location: 'local',
      get: async () => artifact,
      contentFolder: (_task: string, artifactId: string, version: number | 'original') => `/artifacts/${artifactId}/v${version}`,
      readFile: async () => null,
      addPendingPrompt: async () => {},
      dropPendingPrompt: async () => {},
    } as unknown as ArtifactDeliveryScope['store'],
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
function taskAgentRig(agentLeft: boolean, state: { writable?: boolean; starting?: boolean; retires?: boolean; linePending?: boolean; lineRunsDuringLook?: boolean } = {}) {
  const { pasted, context } = rig(() => Promise.resolve());
  const retired: string[] = [];
  let linePending = state.linePending === true;
  Object.assign(context.sessionManager, {
    findLiveSessionByTaskId: () => (retired.length === 0 ? { id: 'session-1' } : undefined),
    isWritable: () => retired.length === 0 && state.writable !== false,
    agentStartPending: () => state.starting === true,
    hasAgentLeft: async () => {
      if (state.lineRunsDuringLook) linePending = false;
      return agentLeft;
    },
    isLaunchLinePending: () => linePending,
    retireAgentlessSession: (sessionId: string) => { if (state.retires !== false) retired.push(sessionId); },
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

  // The sweep keeps a launch inside its start bound, so the retirement does nothing there (DESKTOP-4Z).
  it.each([
    { label: 'still starting while its shell has not run the launch line', linePending: true, lineRunsDuringLook: false, refusal: 'The agent is still starting. Try again in a moment.' },
    { label: 'still starting when its shell ran the line during the look', linePending: true, lineRunsDuringLook: true, refusal: 'The agent is still starting. Try again in a moment.' },
    { label: 'just exited once it has', linePending: false, lineRunsDuringLook: false, refusal: 'The agent just exited. Try again in a minute.' },
  ])('is refused, never pasted, when no agent process is there yet: $label', async ({ linePending, lineRunsDuringLook, refusal }) => {
    const { pasted, context } = taskAgentRig(true, { retires: false, linePending, lineRunsDuringLook });
    const caught = await sendArtifactMessage(context, scopeFor('task-1', () => Promise.resolve(null)), notes('bluer')).catch((thrown: unknown) => thrown);
    expect(caught).toBeInstanceOf(RefusalError);
    expect((caught as RefusalError).message).toBe(refusal);
    expect(pasted).toEqual([]);
  });
});

describe('a message for a task agent whose shell is up before the agent', () => {
  const own = () => scopeFor('task-starting', () => Promise.resolve(null));

  it('is held for that session and never pasted, and the owner is told it was sent', async () => {
    const { pasted, context } = taskAgentRig(false, { starting: true });
    const result = await sendArtifactMessage(context, own(), notes('bluer'));
    expect(result).toEqual({ outcome: 'sent', sessionId: 'session-1' });
    expect(pasted).toEqual([]);
    expect(held.inputs).toHaveLength(1);
    expect(held.inputs[0].sentToSession).toBe('session-1');
    expect(held.inputs[0].message).toContain('bluer');
  });

  it('names an image that waits in the box, since a held message carries none', async () => {
    const { context } = taskAgentRig(false, { starting: true });
    const result = await sendArtifactMessage(context, own(), { ...notes('bluer'), images: [{ number: 1, path: 'not-a-pasted-image.png' }] });
    expect(result).toEqual({ outcome: 'sent', sessionId: 'session-1', imagesNotSent: [1] });
    expect(held.inputs).toHaveLength(1);
  });

  it('refuses a message of images alone, holding and pasting nothing', async () => {
    const { pasted, context } = taskAgentRig(false, { starting: true });
    const images = [{ number: 1, path: path.join(pastedImageTempDir(), 'pasted-image-1-0.png') }];
    const caught = await sendArtifactMessage(context, own(), { ...notes(''), notes: [], images }).catch((thrown: unknown) => thrown);
    expect(caught).toBeInstanceOf(RefusalError);
    expect((caught as RefusalError).message).toBe('The agent is still starting. Try again in a moment.');
    expect(held.inputs).toEqual([]);
    expect(pasted).toEqual([]);
  });

  it('is held for a live session that cannot take a paste, and the owner is told it is held', async () => {
    const { pasted, context } = taskAgentRig(false, { writable: false });
    const result = await sendArtifactMessage(context, own(), notes('bluer'));
    expect(result).toEqual({ outcome: 'held', sessionId: null });
    expect(pasted).toEqual([]);
    expect(held.inputs).toHaveLength(1);
    expect(held.inputs[0].sentToSession).toBe('session-1');
  });

  it('holds no second copy of a message already held, and hands the held one to the same session', async () => {
    const { context } = taskAgentRig(false, { starting: true });
    await sendArtifactMessage(context, own(), notes('bluer'));
    held.alreadyHeld.push(held.messages[0]);
    held.inputs.length = 0;

    const result = await sendArtifactMessage(context, own(), notes('bluer'));

    expect(result).toEqual({ outcome: 'sent', sessionId: 'session-1' });
    expect(held.inputs).toEqual([]);
    expect(held.handedOver).toEqual([{ projectId: 'project-1', taskId: 'task-starting', sentToSession: 'session-1' }]);
  });
});

describe('where the noted files are', () => {
  const boardsFile = canvasManifestFile({ boards: [{ file: 'cart.html', title: 'Cart', width: 1280 }, { file: 'payment.html', title: 'Payment', width: 1280 }] }).bytes;
  const noteOnPayment = { kind: 'notes', artifactId: 'artifact-1', version: 1, notes: [{ number: 1, text: 'bluer', board: 1, boardTitle: 'Payment' }] };
  const scopeWith = (taskId: string, store: Record<string, unknown>): ArtifactDeliveryScope => {
    const base = scopeFor(taskId, () => Promise.resolve(null));
    return { ...base, store: { ...base.store, ...store } as unknown as ArtifactDeliveryScope['store'] };
  };

  it('is said with the noted board\'s own file, so the agent asks no tool for them', async () => {
    const { pasted, context } = taskAgentRig(false);
    await sendArtifactMessage(context, scopeWith('task-files', { readFile: async () => boardsFile }), noteOnPayment);
    expect(pasted[0]).toContain('Its files are in /artifacts/artifact-1/v1.');
    expect(pasted[0]).toContain('[board B "Payment" in payment.html]');
    expect(pasted[0]).not.toContain('kangentic_artifact_read');
  });

  it('is said with the folder a Design agent may draw in, and the task\'s own agent is given none', async () => {
    const drawingFolder = () => path.join('work', 'drawings', 'task-1');
    const toDesign = rig(() => Promise.resolve());
    await sendArtifactMessage(toDesign.context, { ...scopeFor('task-draws', () => Promise.resolve('design-session')), drawingFolder }, noteOnPayment);
    expect(toDesign.pasted[0]).toContain(`Copy them into ${drawingFolder()},`);
    const toTask = taskAgentRig(false);
    await sendArtifactMessage(toTask.context, { ...scopeFor('task-own', () => Promise.resolve(null)), drawingFolder }, noteOnPayment);
    expect(toTask.pasted[0]).toContain('Copy them, make the changes in the copy');
  });

  it('names the wireframe board by its place on the canvas when a real board comes first', async () => {
    const mixed = canvasManifestFile({
      boards: [
        { file: 'cart.html', title: 'Cart', width: 1280 },
        { file: 'payment.html', title: 'Payment', width: 1280, fidelity: 'wireframe' },
      ],
    }).bytes;
    const { pasted, context } = taskAgentRig(false);
    await sendArtifactMessage(context, scopeWith('task-wireframe', { readFile: async () => mixed }), noteOnPayment);
    expect(pasted[0]).toContain('Board B "Payment" is a wireframe');
    expect(pasted[0]).not.toContain('Board A');
    expect(pasted[0]).not.toContain('"Cart" is a wireframe');
  });

  it('never stops a note when the version cannot be read', async () => {
    const { pasted, context } = taskAgentRig(false);
    await sendArtifactMessage(context, scopeWith('task-files-unread', { readFile: async () => { throw new Error('the host is gone'); } }), noteOnPayment);
    expect(pasted[0]).toContain('[board B "Payment"] bluer');
  });

  it('is left to the read tool for a version that is gone', async () => {
    const { pasted, context } = taskAgentRig(false);
    await sendArtifactMessage(context, scopeWith('task-files-gone', {}), { ...noteOnPayment, version: 9 });
    expect(pasted[0]).toContain('Read it with kangentic_artifact_read');
    expect(pasted[0]).not.toContain('Its files are in');
  });
});

describe('an Edit on a claude.ai canvas Original', () => {
  const claudeArtifact: LocalArtifact = {
    ...artifact,
    original: { kind: 'claude', url: 'https://claude.ai/design/canvas-1', bytes: 10, savedAt: '2026-01-01T00:00:00.000Z' },
  };
  const manifestOf = (count: number) => canvasManifestFile({
    boards: Array.from({ length: count }, (_, index) => ({ file: `board-${index + 1}.html`, title: `Board ${index + 1}`, width: 1280 })),
  }).bytes;
  const editScope = (taskId: string, readManifest: () => Promise<Buffer | null>): ArtifactDeliveryScope => {
    const base = scopeFor(taskId, () => Promise.resolve(null));
    return { ...base, store: { ...base.store, get: async () => claudeArtifact, readFile: readManifest } as unknown as ArtifactDeliveryScope['store'] };
  };
  const edit = { kind: 'edit', artifactId: 'artifact-1', version: null, notes: [] };
  const namesBoards = (message: string) => message.includes('canvas.json lists its 3 boards in order');

  it('names the boards canvas.json lists, pasted into a running agent and held for a task with none', async () => {
    const running = taskAgentRig(false);
    await sendArtifactMessage(running.context, editScope('task-edit-running', async () => manifestOf(3)), edit);
    expect(running.pasted.map(namesBoards)).toEqual([true]);

    const absent = taskAgentRig(true);
    const scope = editScope('task-edit-held', async () => manifestOf(3));
    expect(await sendArtifactMessage(absent.context, scope, edit)).toEqual({ outcome: 'held', sessionId: null });
    expect(held.messages.map(namesBoards)).toEqual([true]);

    // A second press while the first is still held keeps one held message and hands that one over.
    held.alreadyHeld.push(held.messages[0]);
    await sendArtifactMessage(absent.context, scope, edit);
    expect(held.inputs).toHaveLength(1);
    expect(held.handedOver).toHaveLength(1);
  });

  it('still sends, worded as one page, when canvas.json cannot be read', async () => {
    const { pasted, context } = taskAgentRig(false);
    await sendArtifactMessage(context, editScope('task-edit-unreadable', async () => { throw new Error('read failed'); }), edit);
    expect(pasted).toHaveLength(1);
    expect(pasted[0]).toContain('Its Original is a saved web page');
    expect(namesBoards(pasted[0])).toBe(false);
  });
});

describe('the design guide', () => {
  const guided = (payload: string) => payload.includes('<design_guide>');

  it('reaches the task\'s own agent once, and an agent that has it keeps it when it changes (#1510)', async () => {
    const { pasted, context } = taskAgentRig(false);
    const scope = scopeFor('task-guide', () => Promise.resolve(null));
    Object.assign(context.sessionManager, { findLiveSessionByTaskId: () => ({ id: 'session-guide' }) });
    await sendArtifactMessage(context, scope, notes('first'));
    await sendArtifactMessage(context, scope, notes('second'));
    config.designGuideChanges = [{ id: 'added-1', at: null, text: 'Draw every option side by side on one board.', after: null }];
    await sendArtifactMessage(context, scope, notes('third'));
    expect(pasted.map(guided)).toEqual([true, false, false]);
    expect(pasted[0]).toContain(DEFAULT_DESIGN_GUIDE.split('\n')[0]);
    Object.assign(context.sessionManager, { findLiveSessionByTaskId: () => ({ id: 'session-guide-next' }) });
    await sendArtifactMessage(context, scope, notes('fourth'));
    expect(pasted[3]).toContain('Draw every option side by side on one board.');
  });

  it('names each of the owner\'s notes by the id a rule needs, and none of a relayed one (#1510)', async () => {
    const { pasted, context } = taskAgentRig(false);
    const scope = scopeFor('task-note-ids', () => Promise.resolve(null));
    await sendArtifactMessage(context, scope, notes('Recommended first'));
    await sendArtifactMessage(context, scope, notes('Recommended first'), { from: 'task_agent' });
    const id = noteIdOf('artifact-1', 'Recommended first');
    expect(pasted[0]).toContain(`save it as a rule with kangentic_design_guide, without asking. Its noteId: the text above is ${id}.`);
    // The owner's own words still open the message, for a column that matches them.
    expect(pasted[0].startsWith('Recommended first\n')).toBe(true);
    expect(pasted[1]).not.toContain(id);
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

  it('is copied to the host of a remote project and named by its path there', async () => {
    remote.isRemote = true;
    const { pasted, context } = rig(() => Promise.resolve());
    await sendArtifactMessage(context, scopeInProject('task-capture-remote'), { ...notes('bluer'), capturePngBase64 });
    expect(remote.copied).toHaveLength(1);
    expect(pasted[0]).toContain(`/srv/app/${path.basename(remote.copied[0])}`);
  });

  it('is left out when the host did not take it, and the notes still go', async () => {
    remote.isRemote = true;
    remote.failure = 'The host is not connected.';
    const { pasted, context } = rig(() => Promise.resolve());
    await sendArtifactMessage(context, scopeInProject('task-capture-no-host'), { ...notes('bluer'), capturePngBase64 });
    expect(pasted[0]).toContain('bluer');
    expect(pasted[0]).not.toContain('@/srv/app/');
  });

  it('is removed again when the paste fails', async () => {
    const { context } = rig(() => Promise.reject(new Error('the terminal closed')));
    await expect(sendArtifactMessage(context, scopeInProject('task-capture-lost'), { ...notes('lost'), capturePngBase64 })).rejects.toThrow('the terminal closed');
    expect(fs.readdirSync(capturesOf())).toEqual([]);
  });
});

describe('images from the message box', () => {
  const sessionId = '0a1b2c3d-0000-4000-8000-000000000002';
  let root: string;
  let projectPath: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-delivery-images-'));
    projectPath = path.join(root, 'project');
    vi.spyOn(os, 'tmpdir').mockReturnValue(root);
    fs.mkdirSync(pastedImageTempDir(), { recursive: true });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  const saved = (name: string): string => {
    const filePath = path.join(pastedImageTempDir(), name);
    fs.writeFileSync(filePath, name);
    return filePath;
  };
  const scope = (taskId: string): ArtifactDeliveryScope => ({ ...scopeFor(taskId, () => Promise.resolve(sessionId)), projectPath });
  const imagesOnly = (images: Array<{ number: number; path: string }>) => ({ ...notes(''), notes: [], images });

  it('go alone or beside notes, each copied beside the session and named by its number', async () => {
    const { pasted, context } = rig(() => Promise.resolve());
    const result = await sendArtifactMessage(context, scope('task-images'), imagesOnly([{ number: 1, path: saved('pasted-image-1-0.png') }]));
    expect(result).toEqual({ outcome: 'sent', sessionId });
    const [, agentPath] = /Image 1: @(\S+)/.exec(pasted[0]) ?? [];
    expect(agentPath).toContain(`.kangentic/sessions/${sessionId}/captures/`);
    expect(fs.readFileSync(path.join(projectPath, agentPath), 'utf8')).toBe('pasted-image-1-0.png');
  });

  it('that are gone are counted, and a message of nothing else is refused', async () => {
    const { pasted, context } = rig(() => Promise.resolve());
    const gone = path.join(pastedImageTempDir(), 'pasted-image-2-0.png');
    const result = await sendArtifactMessage(context, scope('task-images-gone'), { ...notes('bluer'), images: [{ number: 1, path: gone }, { number: 2, path: saved('pasted-image-3-0.png') }] });
    expect(result).toEqual({ outcome: 'sent', sessionId, imagesNotSent: [1] });
    expect(pasted[0]).toContain('Image 2: @');
    expect(pasted[0]).not.toContain('Image 1: @');
    await expect(sendArtifactMessage(context, scope('task-images-gone'), imagesOnly([{ number: 1, path: gone }]))).rejects.toBeInstanceOf(RefusalError);
  });

  it('are never read from outside the pasted-image folder', async () => {
    const { context } = rig(() => Promise.resolve());
    const outside = path.join(root, 'pasted-image-9.png');
    fs.writeFileSync(outside, 'secret');
    await expect(sendArtifactMessage(context, scope('task-images-outside'), imagesOnly([{ number: 1, path: outside }]))).rejects.toThrow('Write a note first');
  });

  it('wait in the box when the message is held for the next agent', async () => {
    const { context } = taskAgentRig(true);
    const own = { ...scope('task-images-held'), designAgentSession: () => Promise.resolve(null) };
    const image = { number: 1, path: saved('pasted-image-4-0.png') };
    expect(await sendArtifactMessage(context, own, { ...notes('bluer'), images: [image] })).toEqual({ outcome: 'held', sessionId: null, imagesNotSent: [1] });
    await expect(sendArtifactMessage(context, own, imagesOnly([image]))).rejects.toBeInstanceOf(RefusalError);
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
    // Waited for, not one tick: the send reads the project's files before it pastes.
    await vi.waitFor(() => expect(pasted).toHaveLength(1));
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

  // #1495: the task's agent relays the owner's words. They are kept as the task's agent's, and never
  // pasted as the owner's own typing.
  it('keeps a relay\'s notes as the task\'s agent\'s, pastes them as no one\'s typing, and takes back only its own copy', async () => {
    const steps: string[] = [];
    const origins: Array<string | undefined> = [];
    const { context } = rig(() => Promise.resolve());
    Object.assign(context.terminalSubmit, {
      submitContent: async (_sessionId: string, payload: string, submitOptions: { origin?: string }) => {
        origins.push(submitOptions.origin);
        if (payload.includes('lost')) throw new Error('the terminal closed');
      },
    });
    const scope = scopeFor('task-1', () => Promise.resolve('session-1'));
    scope.store.addPendingPrompt = async (_taskId, _artifactId, kept, from) => { steps.push(`keep ${kept.join()} from ${from}`); };
    scope.store.dropPendingPrompt = async (_taskId, _artifactId, dropped, from) => { steps.push(`drop ${dropped.join()} from ${from}`); };

    await sendArtifactMessage(context, scope, notes('bluer'));
    await sendArtifactMessage(context, scope, notes('Option 2'), { from: 'task_agent' });
    await expect(sendArtifactMessage(context, scope, notes('lost'), { from: 'task_agent' })).rejects.toThrow();
    expect(steps).toEqual(['keep bluer from owner', 'keep Option 2 from task_agent', 'keep lost from task_agent', 'drop lost from task_agent']);
    expect(origins).toEqual(['person', undefined, undefined]);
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

  it('fixes the version the notes are on when they are held for an agent still starting, and not when held for the next one', async () => {
    const turn = { sessionId: 'session-1', turnStartedAt: 1000 };
    noteBuildSave('project-1', 'task-starting', 'artifact-1', turn, 1);
    const { context } = taskAgentRig(false, { starting: true });
    await sendArtifactMessage(context, scopeFor('task-starting', () => Promise.resolve(null)), notes('bluer'));
    // A save before the agent takes the notes makes a new version, as one after a pasted note does.
    expect(buildVersionFor('project-1', 'task-starting', 'artifact-1', turn)).toBeUndefined();

    noteBuildSave('project-1', 'task-next', 'artifact-1', turn, 1);
    const { context: nextContext } = taskAgentRig(false, { writable: false });
    await sendArtifactMessage(nextContext, scopeFor('task-next', () => Promise.resolve(null)), notes('bluer'));
    // No agent is running, so no build is in flight to fix.
    expect(buildVersionFor('project-1', 'task-next', 'artifact-1', turn)).toBe(1);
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

/**
 * A brief the task's own agent sends its Design agent (#1449) takes the path a note from the view
 * takes. What an owner loses if these go: a brief and a note mixed in one prompt, a Design agent
 * that draws with no guide or reads it twice, or a canvas saved over the version a brief was about.
 */
describe('a brief from the task\'s own agent', () => {
  const guided = (text: string) => text.includes('<design_guide>');
  /** The paste the send coordinator does, recorded: it lands unless a test says otherwise. */
  function pasteInto(texts: string[], lands = true) {
    return async (delivery: { sessionId: string; text: string; landed(): void }) => {
      texts.push(delivery.text);
      if (lands) delivery.landed();
      return delivery.sessionId;
    };
  }

  it('waits for a note the view sent first, and a note sent after waits for it', async () => {
    const notePaste = deferred<void>();
    const { pasted, context } = rig((payload) => (payload.includes('from the view') ? notePaste.promise : Promise.resolve()));
    const briefs: string[] = [];
    const gateway = designAgentGateway(context);

    const note = sendArtifactMessage(context, scopeFor('task-mixed', () => Promise.resolve('design-session')), notes('from the view'));
    const brief = gateway.deliver({ projectId: 'project-1', taskId: 'task-mixed', message: 'Draw the settings page.' }, pasteInto(briefs));
    await vi.waitFor(() => expect(pasted).toHaveLength(1));
    expect(briefs).toEqual([]);

    notePaste.resolve();
    await note;
    await expect(brief).resolves.toBe('design-session');
    expect(briefs).toHaveLength(1);
    expect(designAgent.startedBy).toEqual(['send']);
  });

  it('carries the design guide ahead of the sender\'s words once, and a note from the view after it carries none', async () => {
    const { pasted, context } = rig(() => Promise.resolve());
    const briefs: string[] = [];
    const gateway = designAgentGateway(context);
    const target = { projectId: 'project-1', taskId: 'task-once' };
    // The guide's record is kept per session for the run, so each test has a Design agent of its own.
    designAgent.session = () => Promise.resolve('design-once');
    briefInFirstMessage('design-once');

    await gateway.deliver({ ...target, message: 'Draw the settings page.' }, pasteInto(briefs));
    await gateway.deliver({ ...target, message: 'Make the header blue.' }, pasteInto(briefs));
    await sendArtifactMessage(context, scopeFor('task-once', () => Promise.resolve('design-once')), notes('bluer'));

    expect(briefs.map(guided)).toEqual([true, false]);
    expect(pasted.map(guided)).toEqual([false]);
    // The message is the last thing in the text, as written.
    expect(briefs[0].endsWith('\n\nDraw the settings page.')).toBe(true);
    // The Design agent is told its whole job once, then reminded in one line.
    expect(briefs.map((text) => text.includes('You are the Design agent for this task.'))).toEqual([true, false]);
    expect(briefs[1].startsWith(DESIGN_AGENT_REMINDER)).toBe(true);
  });

  it('sends the guide again after a brief that never went in', async () => {
    const { context } = rig(() => Promise.resolve());
    const briefs: string[] = [];
    const gateway = designAgentGateway(context);
    const target = { projectId: 'project-1', taskId: 'task-refused' };
    designAgent.session = () => Promise.resolve('design-refused');

    await gateway.deliver({ ...target, message: 'refused at a prompt' }, pasteInto(briefs, false));
    await gateway.deliver({ ...target, message: 'the next one' }, pasteInto(briefs));

    expect(briefs.map(guided)).toEqual([true, true]);
  });

  it('fixes every version the task is building before the brief is pasted', async () => {
    const turn = { sessionId: 'design-session', turnStartedAt: 1000 };
    noteBuildSave('project-1', 'task-building', 'artifact-1', turn, 1);
    noteBuildSave('project-1', 'task-building', 'artifact-2', turn, 3);
    noteBuildSave('project-1', 'task-other', 'artifact-1', turn, 5);
    const { context } = rig(() => Promise.resolve());
    const seenAtPaste: Array<number | undefined> = [];

    await designAgentGateway(context).deliver({ projectId: 'project-1', taskId: 'task-building', message: 'Change both.' }, async () => {
      seenAtPaste.push(
        buildVersionFor('project-1', 'task-building', 'artifact-1', turn),
        buildVersionFor('project-1', 'task-building', 'artifact-2', turn),
        buildVersionFor('project-1', 'task-other', 'artifact-1', turn),
      );
    });

    // A save that answers the brief makes a new version. Another task's build is left alone.
    expect(seenAtPaste).toEqual([undefined, undefined, 5]);
  });

  it('refuses with the same sentence when the choice was cleared while the brief waited its turn', async () => {
    designAgent.session = () => Promise.resolve(null);
    const { context } = rig(() => Promise.resolve());
    const briefs: string[] = [];

    await expect(designAgentGateway(context).deliver({ projectId: 'project-1', taskId: 'task-cleared', message: 'Draw it.' }, pasteInto(briefs)))
      .rejects.toThrow(DESIGN_SEND_REFUSALS.noneSet);
    expect(briefs).toEqual([]);
  });

  it.each([
    ['none is set', { isSet: false, laneRole: null }, DESIGN_SEND_REFUSALS.noneSet],
    ['its task is in To Do', { isSet: true, laneRole: 'todo' }, DESIGN_SEND_REFUSALS.inToDo(7)],
    ['its task is done', { isSet: true, laneRole: 'done' }, DESIGN_SEND_REFUSALS.inDone(7)],
    ['its task is in a working column', { isSet: true, laneRole: null }, null],
  ])('says before any start whether a Design agent can be sent to, when %s', (_case, state, sentence) => {
    designAgent.isSet = state.isSet;
    designAgent.laneRole = state.laneRole;
    const { context } = rig(() => Promise.resolve());
    expect(designAgentGateway(context).refusal('project-1', 'task-asked')).toBe(sentence);
  });
});

describe('whether a delivery is in flight', () => {
  it('is true while a delivery runs or waits its turn, and false once it resolves', async () => {
    const running = deferred<string>();
    expect(deliveryInFlight('project-1', 'task-inflight')).toBe(false);
    const delivery = inDeliveryOrder('project-1', 'task-inflight', () => running.promise);
    expect(deliveryInFlight('project-1', 'task-inflight')).toBe(true);
    // Per project and task: another task's or project's delivery is not this one.
    expect(deliveryInFlight('project-1', 'task-elsewhere')).toBe(false);
    expect(deliveryInFlight('project-2', 'task-inflight')).toBe(false);

    running.resolve('done');
    await delivery;
    await settle();
    expect(deliveryInFlight('project-1', 'task-inflight')).toBe(false);
  });

  it('is false again after a delivery that failed', async () => {
    const running = deferred<string>();
    const delivery = inDeliveryOrder('project-1', 'task-inflight-failed', () => running.promise);
    expect(deliveryInFlight('project-1', 'task-inflight-failed')).toBe(true);

    running.reject(new Error('no agent'));
    await expect(delivery).rejects.toThrow('no agent');
    await settle();
    expect(deliveryInFlight('project-1', 'task-inflight-failed')).toBe(false);
  });

  it('stays true until the last queued delivery ends', async () => {
    const first = deferred<string>();
    const second = deferred<string>();
    const firstDelivery = inDeliveryOrder('project-1', 'task-inflight-queued', () => first.promise);
    const secondDelivery = inDeliveryOrder('project-1', 'task-inflight-queued', () => second.promise);

    first.resolve('first');
    await firstDelivery;
    await settle();
    expect(deliveryInFlight('project-1', 'task-inflight-queued')).toBe(true);

    second.resolve('second');
    await secondDelivery;
    await settle();
    expect(deliveryInFlight('project-1', 'task-inflight-queued')).toBe(false);
  });

  it('makes the Design agent gateway say a send is arriving with no start under way, and not otherwise', async () => {
    const { context } = rig(() => Promise.resolve());
    const gateway = designAgentGateway(context);
    expect(gateway.arriving('project-1', 'task-arriving')).toBe(false);

    const running = deferred<string>();
    const delivery = inDeliveryOrder('project-1', 'task-arriving', () => running.promise);
    expect(designAgent.starting).toBe(false);
    expect(gateway.arriving('project-1', 'task-arriving')).toBe(true);
    expect(gateway.arriving('project-1', 'task-not-arriving')).toBe(false);

    running.resolve('done');
    await delivery;
    await settle();
    expect(gateway.arriving('project-1', 'task-arriving')).toBe(false);

    designAgent.starting = true;
    expect(gateway.arriving('project-1', 'task-arriving')).toBe(true);
  });
});

/**
 * A project with a design kit is named in what reaches a drawing agent (#1488). Without the line the
 * agent captures the app again, or types its styles by hand.
 */
describe('a project with a design kit', () => {
  let projectRoot: string;

  beforeEach(async () => {
    projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-delivery-kit-'));
    await writeDesignKit(localArtifactFs(projectRoot, DESIGN_KIT_FOLDER), {
      url: 'http://localhost:5173/board', kit: { sheets: ['.a{}'], page: '<main></main>', fragments: [], assets: new Map() }, picks: [],
    }, { key: 'origin-localhost-5173', build: null });
  });

  afterEach(() => { fs.rmSync(projectRoot, { recursive: true, force: true }); });

  const KIT_LINE = 'This project has a design kit, captured from http://localhost:5173/board';

  it('is named in the notes pasted for an agent', async () => {
    const { pasted, context } = taskAgentRig(false);
    await sendArtifactMessage(context, { ...scopeFor('task-kit-notes', () => Promise.resolve(null)), projectPath: projectRoot }, notes('bluer'));
    expect(pasted[0]).toContain(KIT_LINE);
  });

  it('is named in the brief a Design agent is sent, ahead of the sender\'s words', async () => {
    const { context } = rig(() => Promise.resolve());
    Object.assign(context.projectRepo, { getById: () => ({ id: 'project-1', path: projectRoot }) });
    const briefs: string[] = [];

    await designAgentGateway(context).deliver({ projectId: 'project-1', taskId: 'task-kit-brief', message: 'Draw the settings page.' }, async (delivery) => {
      briefs.push(delivery.text);
      delivery.landed();
      return delivery.sessionId;
    });

    expect(briefs[0]).toContain(KIT_LINE);
    expect(briefs[0].endsWith('\n\nDraw the settings page.')).toBe(true);
  });
});

/**
 * Where a Design agent's page to capture is served (#1495) rides the messages it is sent. What an owner
 * loses if it goes: a Design agent that captures the app from a guessed address, or a served build the
 * agent is never told about. A task's own agent is told nothing of it.
 */
describe('the served-build line in a message', () => {
  const SERVE_LINE = 'SERVED-BUILD-SENTINEL http://127.0.0.1:7123/';

  it('is in the notes pasted for a Design agent when there is one, asked for that task', async () => {
    serveLine.answer = SERVE_LINE;
    const { pasted, context } = rig(() => Promise.resolve());
    await sendArtifactMessage(context, scopeFor('task-serve-notes', () => Promise.resolve('design-serve-notes')), notes('bluer'));
    expect(pasted[0]).toContain(SERVE_LINE);
    expect(serveLine.asked.map((ask) => ask.taskId)).toEqual(['task-serve-notes']);
  });

  it('is left out of the notes for a Design agent when there is none', async () => {
    serveLine.answer = null;
    const { pasted, context } = rig(() => Promise.resolve());
    await sendArtifactMessage(context, scopeFor('task-serve-none', () => Promise.resolve('design-serve-none')), notes('bluer'));
    expect(pasted).toHaveLength(1);
    expect(pasted[0]).not.toContain('SERVED-BUILD-SENTINEL');
  });

  it('is never asked for, nor said, to the task\'s own agent', async () => {
    serveLine.answer = SERVE_LINE;
    const { pasted, context } = taskAgentRig(false);
    await sendArtifactMessage(context, scopeFor('task-serve-own', () => Promise.resolve(null)), notes('bluer'));
    expect(pasted[0]).not.toContain(SERVE_LINE);
    expect(serveLine.asked).toEqual([]);
  });

  it('is in the brief a Design agent is sent when there is one, ahead of the sender\'s words', async () => {
    serveLine.answer = SERVE_LINE;
    const { context } = rig(() => Promise.resolve());
    Object.assign(context.projectRepo, { getById: () => ({ id: 'project-1', path: 'project-root' }) });
    const briefs: string[] = [];
    await designAgentGateway(context).deliver({ projectId: 'project-1', taskId: 'task-serve-brief', message: 'Draw the settings page.' }, async (delivery) => {
      briefs.push(delivery.text);
      return delivery.sessionId;
    });
    expect(briefs[0]).toContain(SERVE_LINE);
    expect(briefs[0].indexOf(SERVE_LINE)).toBeLessThan(briefs[0].indexOf('Draw the settings page.'));
    expect(serveLine.asked).toEqual([{ projectPath: 'project-root', taskId: 'task-serve-brief' }]);
  });

  it('is left out of the brief when there is none', async () => {
    serveLine.answer = null;
    const { context } = rig(() => Promise.resolve());
    const briefs: string[] = [];
    await designAgentGateway(context).deliver({ projectId: 'project-1', taskId: 'task-serve-brief-none', message: 'Draw the settings page.' }, async (delivery) => {
      briefs.push(delivery.text);
      return delivery.sessionId;
    });
    expect(briefs).toHaveLength(1);
    expect(briefs[0]).not.toContain('SERVED-BUILD-SENTINEL');
    expect(briefs[0].endsWith('\n\nDraw the settings page.')).toBe(true);
  });
});

/**
 * What the Artifacts view waits on after a send (#1482): the answer tracker is told of each send, when its
 * paste entered, and when it never went in. What an owner loses if these go: a "building" state that never
 * ends, ends at the wrong turn, or waits on a send that never reached the agent.
 */
describe('what a send tells the answer tracker', () => {
  const identity = (taskId: string, sessionId: string) => ({ projectId: 'project-1', taskId, artifactId: 'artifact-1', sessionId });
  let trackerCalls: string[];
  let tracker: ArtifactAnswerTurns;

  beforeEach(() => {
    trackerCalls = [];
    tracker = {
      noteSent: vi.fn(() => { trackerCalls.push('sent'); }),
      noteLanded: vi.fn(() => { trackerCalls.push('landed'); }),
      noteHeldLanded: vi.fn(),
      forgetSend: vi.fn(() => { trackerCalls.push('forgot'); }),
      onAgentEvent: vi.fn(),
      onTurnEnded: vi.fn(),
      onSessionGone: vi.fn(),
    };
    setActiveArtifactAnswerTurns(tracker);
  });
  afterEach(() => { setActiveArtifactAnswerTurns(null); });

  /** A paste target whose submit records its options, and rejects when asked. */
  function pasteRig(failure: Error | null) {
    const { context } = rig(() => Promise.resolve());
    const submitted: Array<{ order: string[]; onEntered?: () => void }> = [];
    context.terminalSubmit.submitContent = vi.fn(async (_sessionId: string, _payload: string, options: { onEntered?: () => void }) => {
      submitted.push({ order: [...trackerCalls], onEntered: options.onEntered });
      if (failure) throw failure;
    }) as never;
    return { context, submitted };
  }

  it('notes a paste before it is submitted, and says it landed when the Enter went in, not when it resolved', async () => {
    const { context, submitted } = pasteRig(null);
    await sendArtifactMessage(context, scopeFor('task-answer', () => Promise.resolve('session-answer')), notes('bluer'));

    expect(tracker.noteSent).toHaveBeenCalledTimes(1);
    expect(tracker.noteSent).toHaveBeenCalledWith(identity('task-answer', 'session-answer'));
    // Noted ahead of the submit, which the answer can come back inside of.
    expect(submitted[0].order).toEqual(['sent']);
    // The send resolved, yet nothing landed: only the paste's own Enter says so.
    expect(tracker.noteLanded).not.toHaveBeenCalled();
    expect(tracker.forgetSend).not.toHaveBeenCalled();

    submitted[0].onEntered?.();
    expect(tracker.noteLanded).toHaveBeenCalledTimes(1);
    expect(tracker.noteLanded).toHaveBeenCalledWith(identity('task-answer', 'session-answer'));
  });

  it('forgets a send whose paste was refused, so nothing waits on it', async () => {
    const { context } = pasteRig(new Error('the terminal closed'));
    await expect(sendArtifactMessage(context, scopeFor('task-answer-lost', () => Promise.resolve('session-lost')), notes('lost'))).rejects.toThrow('the terminal closed');

    expect(trackerCalls).toEqual(['sent', 'forgot']);
    expect(tracker.forgetSend).toHaveBeenCalledWith(identity('task-answer-lost', 'session-lost'));
    expect(tracker.noteLanded).not.toHaveBeenCalled();
  });

  describe('for an agent that is still starting', () => {
    const own = () => scopeFor('task-answer-starting', () => Promise.resolve(null));

    it('notes the fresh hold\'s row, which lands with the held-message paste that carries it', async () => {
      const { context } = taskAgentRig(false, { starting: true });
      await sendArtifactMessage(context, own(), notes('bluer'));

      expect(tracker.noteSent).toHaveBeenCalledTimes(1);
      expect(tracker.noteSent).toHaveBeenCalledWith({ ...identity('task-answer-starting', 'session-1'), heldRowId: FRESH_HELD_ROW_ID });
      expect(tracker.noteLanded).not.toHaveBeenCalled();
    });

    it('notes the row already held for the same message, not a fresh one', async () => {
      const { context } = taskAgentRig(false, { starting: true });
      await sendArtifactMessage(context, own(), notes('bluer'));
      held.alreadyHeld.push(held.messages[0]);
      vi.mocked(tracker.noteSent).mockClear();

      const result = await sendArtifactMessage(context, own(), notes('bluer'));

      expect(result).toEqual({ outcome: 'sent', sessionId: 'session-1' });
      expect(tracker.noteSent).toHaveBeenCalledTimes(1);
      expect(tracker.noteSent).toHaveBeenCalledWith({ ...identity('task-answer-starting', 'session-1'), heldRowId: alreadyHeldRowId(0) });
      expect(held.handedOver).toHaveLength(1);
    });

    it('notes nothing and answers with no session when a delivery under way already carries the held row', async () => {
      const { context } = taskAgentRig(false, { starting: true });
      await sendArtifactMessage(context, own(), notes('bluer'));
      held.alreadyHeld.push(held.messages[0]);
      held.claimedRowIds.add(alreadyHeldRowId(0));
      vi.mocked(tracker.noteSent).mockClear();

      const result = await sendArtifactMessage(context, own(), notes('bluer'));

      expect(result).toEqual({ outcome: 'sent', sessionId: null });
      expect(tracker.noteSent).not.toHaveBeenCalled();
      expect(held.handedOver).toEqual([]);
    });
  });

  it('notes nothing for a message held for the next agent, which no session will answer', async () => {
    const { context } = taskAgentRig(false, { writable: false });
    const result = await sendArtifactMessage(context, scopeFor('task-answer-next', () => Promise.resolve(null)), notes('bluer'));

    expect(result).toEqual({ outcome: 'held', sessionId: null });
    expect(held.inputs).toHaveLength(1);
    expect(tracker.noteSent).not.toHaveBeenCalled();
  });
});
