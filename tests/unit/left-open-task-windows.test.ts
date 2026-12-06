/**
 * Which tasks count as open because the owner left their window open in a project
 * they switched away from. The idle sweep never pauses such a task's agent, so a
 * wrong yes keeps an agent alive nobody looks at, and a wrong no pauses the one the
 * owner left open on a question and drops it from the sidebar's waiting count.
 */
import { describe, it, expect } from 'vitest';
import { isTaskLeftOpenInBackground } from '../../src/main/task-detail/left-open-task-windows';
import { WORKSPACE_SCHEMA_VERSION } from '../../src/shared/types';
import type { SerializedWorkspace } from '../../src/shared/types';

const BACKGROUND_PROJECT = 'project-background';
const FRONT_PROJECT = 'project-front';
const TASK = 'task-left-open';

type SavedWindow = SerializedWorkspace['windows'][number];

function savedWindow(fields: Partial<SavedWindow>): SavedWindow {
  return {
    taskId: TASK,
    title: 'Left open',
    geometry: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 },
    restoreGeometry: null,
    state: 'floating',
    ...fields,
  };
}

function layout(windows: SavedWindow[], version = WORKSPACE_SCHEMA_VERSION): SerializedWorkspace {
  return { version, windows, tileTree: null, tileTreeRect: { x: 0, y: 0, w: 1, h: 1 }, focusedTaskId: null };
}

describe('isTaskLeftOpenInBackground', () => {
  it('counts a task window in the saved layout of a project not in front', () => {
    const layouts = { [BACKGROUND_PROJECT]: layout([savedWindow({ kind: 'task-detail' })]) };
    expect(isTaskLeftOpenInBackground(layouts, FRONT_PROJECT, BACKGROUND_PROJECT, TASK)).toBe(true);
    // Before the renderer opens a project at launch, nothing is in front.
    expect(isTaskLeftOpenInBackground(layouts, null, BACKGROUND_PROJECT, TASK)).toBe(true);
  });

  it('counts a window saved before windows carried a kind, as the restore reads it', () => {
    const layouts = { [BACKGROUND_PROJECT]: layout([savedWindow({})]) };
    expect(isTaskLeftOpenInBackground(layouts, FRONT_PROJECT, BACKGROUND_PROJECT, TASK)).toBe(true);
  });

  it('never answers the project in front from its layout, which lags a close', () => {
    const layouts = { [FRONT_PROJECT]: layout([savedWindow({ kind: 'task-detail' })]) };
    expect(isTaskLeftOpenInBackground(layouts, FRONT_PROJECT, FRONT_PROJECT, TASK)).toBe(false);
  });

  it.each(['conversation', 'command-terminal'] as const)('does not count a %s window whose anchor matches the task id', (kind) => {
    const layouts = { [BACKGROUND_PROJECT]: layout([savedWindow({ kind })]) };
    expect(isTaskLeftOpenInBackground(layouts, FRONT_PROJECT, BACKGROUND_PROJECT, TASK)).toBe(false);
  });

  it('counts a window whose kind it does not know, as the restore reads it', () => {
    const unknownKind = savedWindow({ kind: 'retired-kind' as unknown as SavedWindow['kind'] });
    const layouts = { [BACKGROUND_PROJECT]: layout([unknownKind]) };
    expect(isTaskLeftOpenInBackground(layouts, FRONT_PROJECT, BACKGROUND_PROJECT, TASK)).toBe(true);
  });

  it('skips a corrupt window list or entry from disk instead of throwing into the sweep', () => {
    const corruptEntries = [null, 5, 'text', savedWindow({ kind: 'task-detail' })] as unknown as SavedWindow[];
    const withCorruptEntries = { [BACKGROUND_PROJECT]: layout(corruptEntries) };
    expect(isTaskLeftOpenInBackground(withCorruptEntries, FRONT_PROJECT, BACKGROUND_PROJECT, TASK)).toBe(true);

    for (const windows of [null, {}, 'text']) {
      const corruptList = { [BACKGROUND_PROJECT]: layout(windows as unknown as SavedWindow[]) };
      expect(isTaskLeftOpenInBackground(corruptList, FRONT_PROJECT, BACKGROUND_PROJECT, TASK)).toBe(false);
    }
  });

  it('counts only the window of its own project and task', () => {
    const layouts = { [BACKGROUND_PROJECT]: layout([savedWindow({ taskId: 'another-task' })]) };
    expect(isTaskLeftOpenInBackground(layouts, FRONT_PROJECT, BACKGROUND_PROJECT, TASK)).toBe(false);
    expect(isTaskLeftOpenInBackground(layouts, FRONT_PROJECT, 'another-project', 'another-task')).toBe(false);
  });

  it('reads nothing from a layout the renderer would not restore, or from no layout', () => {
    const unknownVersion = { [BACKGROUND_PROJECT]: layout([savedWindow({})], WORKSPACE_SCHEMA_VERSION + 1) };
    expect(isTaskLeftOpenInBackground(unknownVersion, FRONT_PROJECT, BACKGROUND_PROJECT, TASK)).toBe(false);
    expect(isTaskLeftOpenInBackground({}, FRONT_PROJECT, BACKGROUND_PROJECT, TASK)).toBe(false);
    expect(isTaskLeftOpenInBackground(undefined, FRONT_PROJECT, BACKGROUND_PROJECT, TASK)).toBe(false);
  });
});
