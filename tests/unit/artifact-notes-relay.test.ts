/**
 * The owner's words relayed by the task's own agent (#1495) go out through the Artifacts view's
 * Send path as a note on one version. A Design agent that is not up yet is started, and the
 * calling agent is told so at once, so a failed late delivery is reported instead of thrown.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const gateway = vi.hoisted(() => ({ refusal: vi.fn(), isUp: vi.fn() }));
const sendArtifactMessage = vi.hoisted(() => vi.fn());
const reporter = vi.hoisted(() => ({ report: vi.fn() }));
const getProjectRepos = vi.hoisted(() => vi.fn());
const designAgentSessionFor = vi.hoisted(() => vi.fn());
const drawingFolderFor = vi.hoisted(() => vi.fn());
const artifactStoreFor = vi.hoisted(() => vi.fn(() => ({ marker: 'store' })));
const artifactPlaceFor = vi.hoisted(() => vi.fn(() => ({ marker: 'place' })));

vi.mock('../../src/main/artifacts/design-agent-send', () => ({ designAgentGateway: () => gateway }));
vi.mock('../../src/main/artifacts/local/artifact-delivery', () => ({ sendArtifactMessage }));
vi.mock('../../src/main/analytics/handled-report', () => ({ createChokepointReporter: () => reporter }));
vi.mock('../../src/main/ipc/helpers/project-repos', () => ({ getProjectRepos }));
vi.mock('../../src/main/artifacts/design-agent', () => ({ designAgentSessionFor }));
vi.mock('../../src/main/artifacts/drawing-folder', () => ({ drawingFolderFor }));
vi.mock('../../src/main/artifacts/local/local-artifact-service', () => ({ artifactStoreFor, artifactPlaceFor }));
vi.mock('../../src/main/remote/host-paths', () => ({ agentPathsForProject: () => ({ marker: 'paths' }) }));

import { relayArtifactNotes } from '../../src/main/artifacts/local/artifact-notes-relay';
import { RefusalError } from '../../src/shared/error-reporting/refusal';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { Task } from '../../src/shared/types';

const task = { id: 'task-1', display_id: 42 } as unknown as Task;
const input = { artifactId: 'abcdefghijkl', version: 3, notes: 'Option 2, badge in green' };

function contextWith(project: { path: string } | null): IpcContext {
  return { projectRepo: { getById: vi.fn(() => project) } } as unknown as IpcContext;
}

describe('relayArtifactNotes', () => {
  beforeEach(() => {
    gateway.refusal.mockReset().mockReturnValue(null);
    gateway.isUp.mockReset().mockReturnValue(true);
    sendArtifactMessage.mockReset().mockResolvedValue(undefined);
    reporter.report.mockReset();
    getProjectRepos.mockReset();
    drawingFolderFor.mockReset();
    designAgentSessionFor.mockReset();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('propagates the gateway\'s refusal as a RefusalError and sends nothing', async () => {
    gateway.refusal.mockReturnValue('The Design agent cannot take this now.');

    const failure = await relayArtifactNotes(contextWith({ path: '/mock/project' }), 'project-1', task, input).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(RefusalError);
    expect((failure as RefusalError).message).toBe('The Design agent cannot take this now.');
    expect(gateway.refusal).toHaveBeenCalledWith('project-1', 'task-1');
    expect(sendArtifactMessage).not.toHaveBeenCalled();
  });

  it('refuses a project that is gone', async () => {
    const failure = await relayArtifactNotes(contextWith(null), 'project-1', task, input).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(RefusalError);
    expect((failure as RefusalError).message).toBe('That project is no longer open.');
    expect(sendArtifactMessage).not.toHaveBeenCalled();
  });

  it('answers sent once the send is done, when the Design agent is up', async () => {
    let finished = false;
    sendArtifactMessage.mockImplementation(async () => {
      await Promise.resolve();
      finished = true;
    });

    const outcome = await relayArtifactNotes(contextWith({ path: '/mock/project' }), 'project-1', task, input);

    expect(outcome).toBe('sent');
    expect(finished).toBe(true);
    expect(reporter.report).not.toHaveBeenCalled();
  });

  it('lets a send that fails while the Design agent is up reach the caller', async () => {
    sendArtifactMessage.mockRejectedValue(new RefusalError('The Design agent did not take it.'));

    await expect(relayArtifactNotes(contextWith({ path: '/mock/project' }), 'project-1', task, input)).rejects.toThrow('The Design agent did not take it.');
  });

  it('sends as the task\'s agent, a note on the version with the owner\'s words as note 1', async () => {
    await relayArtifactNotes(contextWith({ path: '/mock/project' }), 'project-1', task, input);

    expect(sendArtifactMessage).toHaveBeenCalledTimes(1);
    const [, dependencies, message, options] = sendArtifactMessage.mock.calls[0];
    expect(message).toEqual({
      kind: 'notes',
      artifactId: 'abcdefghijkl',
      version: 3,
      notes: [{ number: 1, board: null, text: 'Option 2, badge in green' }],
    });
    expect(options).toEqual({ from: 'task_agent' });
    expect(dependencies).toMatchObject({ projectId: 'project-1', projectPath: '/mock/project', taskId: 'task-1', store: { marker: 'store' } });
  });

  it('draws in the task\'s current drawing folder, and none once the task is gone', async () => {
    await relayArtifactNotes(contextWith({ path: '/mock/project' }), 'project-1', task, input);
    const dependencies = sendArtifactMessage.mock.calls[0][1] as { drawingFolder: () => string | null; designAgentSession: () => unknown };

    const current = { id: 'task-1', title: 'fresh' };
    getProjectRepos.mockReturnValue({ tasks: { getById: () => current } });
    drawingFolderFor.mockReturnValue('/mock/project/.kangentic/drawings/task-1');
    expect(dependencies.drawingFolder()).toBe('/mock/project/.kangentic/drawings/task-1');
    expect(drawingFolderFor).toHaveBeenCalledWith(current, '/mock/project');

    getProjectRepos.mockReturnValue({ tasks: { getById: () => null } });
    expect(dependencies.drawingFolder()).toBeNull();

    dependencies.designAgentSession();
    expect(designAgentSessionFor).toHaveBeenCalledWith(expect.anything(), 'project-1', 'task-1', 'send');
  });

  it('answers starting at once when the Design agent is not up, without waiting on the send', async () => {
    gateway.isUp.mockReturnValue(false);
    sendArtifactMessage.mockReturnValue(new Promise(() => {}));

    const outcome = await relayArtifactNotes(contextWith({ path: '/mock/project' }), 'project-1', task, input);

    expect(outcome).toBe('starting');
    expect(gateway.isUp).toHaveBeenCalledWith('task-1');
    expect(sendArtifactMessage).toHaveBeenCalledTimes(1);
  });

  it('reports a send that fails after the Design agent was told it is starting, and does not throw', async () => {
    gateway.isUp.mockReturnValue(false);
    const failure = new Error('start failed');
    sendArtifactMessage.mockRejectedValue(failure);

    const outcome = await relayArtifactNotes(contextWith({ path: '/mock/project' }), 'project-1', task, input);

    expect(outcome).toBe('starting');
    await vi.waitFor(() => expect(reporter.report).toHaveBeenCalledTimes(1));
    expect(reporter.report).toHaveBeenCalledWith(failure, { tags: { stage: 'deliver_after_start' } });
  });
});
