/**
 * project-store `settleOpenProject` and `deleteProject` (#913). When the open project is taken away (a
 * delete, an SSH host's removal or Clear data) the most recently opened project left opens in its place,
 * and the removed one stays current until then. What a user loses if it breaks: the app drops to the
 * app-wide theme for a frame (or for good), or lands on a project they never touched, or stays on a board
 * whose project is gone.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Project, ProjectDeleteResult } from '../../src/shared/types';

vi.mock('../../src/renderer/stores/session-lifecycle-hooks', () => ({
  killTransientSessionForProject: vi.fn(),
}));
vi.mock('../../src/renderer/stores/config-store', () => ({
  useConfigStore: {
    getState: () => ({ config: {}, globalConfig: {}, setProjectFolded: () => {}, clearOpenBoard: () => {} }),
    setState: vi.fn(),
  },
}));
vi.mock('../../src/renderer/stores/project-cache', () => ({
  dropProject: vi.fn(),
}));

const deleteOnMain = vi.fn<(id: string) => Promise<ProjectDeleteResult>>();
const listOnMain = vi.fn<() => Promise<Project[]>>();
const currentOnMain = vi.fn<() => Promise<Project | null>>();
(globalThis as Record<string, unknown>).window = {
  electronAPI: { projects: { delete: deleteOnMain, list: listOnMain, getCurrent: currentOnMain } },
};

import { useProjectStore, type OpenProjectOutcome } from '../../src/renderer/stores/project-store';

function makeProject(id: string, lastOpened: string): Project {
  return { id, name: id, path: `/mock/${id}`, last_opened: lastOpened } as Project;
}

const gone = makeProject('gone', '2026-11-07T00:00:00.000Z');
const recent = makeProject('recent', '2026-11-05T00:00:00.000Z');
const old = makeProject('old', '2026-09-01T00:00:00.000Z');

const openProject = vi.fn<(id: string) => Promise<OpenProjectOutcome>>();
const loadCurrent = vi.fn<() => Promise<void>>();
const realLoadCurrent = useProjectStore.getState().loadCurrent;

beforeEach(() => {
  openProject.mockReset();
  loadCurrent.mockReset();
  openProject.mockResolvedValue('opened');
  loadCurrent.mockResolvedValue(undefined);
  deleteOnMain.mockReset();
  deleteOnMain.mockResolvedValue({ folderLeft: null });
  useProjectStore.setState({ projects: [], currentProject: null, openProject, loadCurrent });
});

describe('settleOpenProject', () => {
  it('leaves a current project that is still listed alone', async () => {
    useProjectStore.setState({ projects: [gone, recent], currentProject: gone });
    await useProjectStore.getState().settleOpenProject();
    expect(openProject).not.toHaveBeenCalled();
    expect(loadCurrent).not.toHaveBeenCalled();
  });

  it('does nothing when no project is open', async () => {
    useProjectStore.setState({ projects: [recent], currentProject: null });
    await useProjectStore.getState().settleOpenProject();
    expect(openProject).not.toHaveBeenCalled();
    expect(loadCurrent).not.toHaveBeenCalled();
  });

  it('opens the most recently opened project left when the current one is gone, and stops once it opened', async () => {
    useProjectStore.setState({ projects: [old, recent], currentProject: gone });
    await useProjectStore.getState().settleOpenProject();
    expect(openProject).toHaveBeenCalledTimes(1);
    expect(openProject).toHaveBeenCalledWith('recent');
    expect(loadCurrent).not.toHaveBeenCalled();
  });

  it.each<OpenProjectOutcome>(['missing-path', 'not-found', 'failed'])(
    'asks main for the current project when the next one answers %s',
    async (outcome) => {
      openProject.mockResolvedValue(outcome);
      useProjectStore.setState({ projects: [recent], currentProject: gone });
      await useProjectStore.getState().settleOpenProject();
      expect(openProject).toHaveBeenCalledWith('recent');
      expect(loadCurrent).toHaveBeenCalledTimes(1);
    },
  );

  it('asks main for the current project, opening nothing, when no project is left', async () => {
    useProjectStore.setState({ projects: [], currentProject: gone });
    await useProjectStore.getState().settleOpenProject();
    expect(openProject).not.toHaveBeenCalled();
    expect(loadCurrent).toHaveBeenCalledTimes(1);
  });
});

describe('deleteProject', () => {
  it('keeps the deleted project current until the next one opens, so the theme never jumps', async () => {
    const currentWhenOpening: Array<string | null> = [];
    openProject.mockImplementation(async () => {
      currentWhenOpening.push(useProjectStore.getState().currentProject?.id ?? null);
      return 'opened';
    });
    useProjectStore.setState({ projects: [gone, recent], currentProject: gone });

    await useProjectStore.getState().deleteProject('gone');

    expect(useProjectStore.getState().projects.map((project) => project.id)).toEqual(['recent']);
    expect(openProject).toHaveBeenCalledWith('recent');
    expect(currentWhenOpening).toEqual(['gone']);
  });

  it('does not open another project when a project other than the open one is deleted', async () => {
    useProjectStore.setState({ projects: [gone, recent], currentProject: recent });
    await useProjectStore.getState().deleteProject('gone');
    expect(openProject).not.toHaveBeenCalled();
    expect(useProjectStore.getState().currentProject?.id).toBe('recent');
  });

  it('takes the project out before main answers, and no list read brings it back meanwhile', async () => {
    let answer: (result: ProjectDeleteResult) => void = () => undefined;
    deleteOnMain.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    // Main still lists the project, and still has it open, while it works.
    listOnMain.mockResolvedValue([gone, recent]);
    currentOnMain.mockResolvedValue(gone);
    useProjectStore.setState({ projects: [gone, recent], currentProject: gone, loadCurrent: realLoadCurrent });
    const listed = () => useProjectStore.getState().projects.map((project) => project.id);

    const deleting = useProjectStore.getState().deleteProject('gone');
    await vi.waitFor(() => expect(openProject).toHaveBeenCalledTimes(1));
    expect(listed()).toEqual(['recent']);
    expect(deleteOnMain.mock.invocationCallOrder[0]).toBeLessThan(openProject.mock.invocationCallOrder[0]);
    await useProjectStore.getState().loadProjects();
    await useProjectStore.getState().loadCurrent();
    expect(listed()).toEqual(['recent']);
    expect(useProjectStore.getState().currentProject).toBeNull();

    const folderLeft = { path: '/mock/gone/.kangentic', reported: true };
    answer({ folderLeft });
    await expect(deleting).resolves.toEqual(folderLeft);
  });

  it('stops hiding the project once the delete is done, so a later list read that holds it shows it', async () => {
    listOnMain.mockResolvedValue([gone, recent]);
    useProjectStore.setState({ projects: [gone, recent], currentProject: recent });

    await useProjectStore.getState().deleteProject('gone');
    expect(useProjectStore.getState().projects.map((project) => project.id)).toEqual(['recent']);

    // The id is the same one again (a host's project comes back with the host): the list is main's word.
    await useProjectStore.getState().loadProjects();
    expect(useProjectStore.getState().projects.map((project) => project.id)).toEqual(['gone', 'recent']);
  });

  it('puts the project back in the list when main could not delete it', async () => {
    deleteOnMain.mockRejectedValue(new Error('database is locked'));
    listOnMain.mockResolvedValue([gone, recent]);
    useProjectStore.setState({ projects: [gone, recent], currentProject: recent });

    await expect(useProjectStore.getState().deleteProject('gone')).rejects.toThrow('database is locked');

    expect(useProjectStore.getState().projects.map((project) => project.id)).toEqual(['gone', 'recent']);
  });
});
