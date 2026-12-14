/**
 * A board card's Artifacts chip (src/renderer/components/artifacts/artifacts-focus.ts).
 *
 * What a user loses if this goes: the chip closes a view that was already open,
 * or opens an overview of one card instead of the artifact.
 */

import { describe, expect, it, vi } from 'vitest';

const session = vi.hoisted(() => ({
  artifactsOpenTasks: new Set<string>(),
  toggleArtifactsOpen: vi.fn(),
  setArtifactsSelected: vi.fn(),
  setDetailTaskId: vi.fn(),
}));
vi.mock('../../src/renderer/stores/session-store', () => ({
  useSessionStore: { getState: () => session },
}));

import { openArtifactsView } from '../../src/renderer/components/artifacts/artifacts-focus';

describe('openArtifactsView', () => {
  it('a card chip opens the view on the only local artifact, and never closes an open view', () => {
    openArtifactsView('task-a', 'page-1');
    expect(session.toggleArtifactsOpen).toHaveBeenCalledWith('task-a');
    expect(session.setArtifactsSelected).toHaveBeenCalledWith('task-a', 'page-1');
    // The open says it is for the view, or a To Do task would open on its form.
    expect(session.setDetailTaskId).toHaveBeenCalledWith('task-a', { artifactsView: true });

    vi.clearAllMocks();
    session.artifactsOpenTasks.add('task-a');
    openArtifactsView('task-a', null);
    expect(session.toggleArtifactsOpen).not.toHaveBeenCalled();
    expect(session.setArtifactsSelected).not.toHaveBeenCalled();
    expect(session.setDetailTaskId).toHaveBeenCalledWith('task-a', { artifactsView: true });
  });
});
