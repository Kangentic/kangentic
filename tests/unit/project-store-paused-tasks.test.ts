/**
 * The renderer half of the sidebar's paused count (#1366). Main pushes the whole map, and every
 * sidebar row selects its own project's array, so a project whose cards did not change must keep
 * the array it had or its row re-renders on every push.
 */
import { describe, expect, it, vi } from 'vitest';
import { mergePausedTasks, useProjectStore } from '../../src/renderer/stores/project-store';
import type { PausedTasksByProject, ProjectPausedTask } from '../../src/shared/types';

function entry(taskId: string, title: string): ProjectPausedTask {
  return { taskId, displayId: 1, title, columnName: 'Planning', suspendedBy: 'user' };
}

describe('mergePausedTasks', () => {
  it('returns the previous map itself when nothing changed', () => {
    const previous: PausedTasksByProject = { a: [entry('t1', 'One')], b: [entry('t2', 'Two')] };
    const next: PausedTasksByProject = { a: [entry('t1', 'One')], b: [entry('t2', 'Two')] };
    expect(mergePausedTasks(previous, next)).toBe(previous);
  });

  it('gives a changed project the new array and keeps an unchanged project\'s old array', () => {
    const previous: PausedTasksByProject = { a: [entry('t1', 'One')], b: [entry('t2', 'Two')] };
    const next: PausedTasksByProject = { a: [entry('t1', 'Renamed')], b: [entry('t2', 'Two')] };
    const merged = mergePausedTasks(previous, next);
    expect(merged).not.toBe(previous);
    expect(merged.a).toBe(next.a);
    expect(merged.b).toBe(previous.b);
  });

  it('drops a project that is absent from the new map, in a new object', () => {
    const previous: PausedTasksByProject = { a: [entry('t1', 'One')], b: [entry('t2', 'Two')] };
    const next: PausedTasksByProject = { a: [entry('t1', 'One')] };
    const merged = mergePausedTasks(previous, next);
    expect(merged).not.toBe(previous);
    expect(Object.keys(merged)).toEqual(['a']);
    expect(merged.a).toBe(previous.a);
  });

  it('takes the new entry when a different project replaces one at the same key count', () => {
    const previous: PausedTasksByProject = { a: [entry('t1', 'One')] };
    const next: PausedTasksByProject = { b: [entry('t2', 'Two')] };
    const merged = mergePausedTasks(previous, next);
    expect(merged).not.toBe(previous);
    expect(Object.keys(merged)).toEqual(['b']);
    expect(merged.b).toBe(next.b);
  });
});

describe('loadPausedTasks', () => {
  it('takes main\'s answer, and a read that fails afterwards leaves those counts in place', async () => {
    const pausedTasks = vi.fn<() => Promise<PausedTasksByProject>>()
      .mockResolvedValueOnce({ a: [entry('t1', 'One')] })
      .mockRejectedValueOnce(new Error('database is locked'));
    vi.stubGlobal('window', { electronAPI: { projects: { pausedTasks } } });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await useProjectStore.getState().loadPausedTasks();
      expect(useProjectStore.getState().pausedTasksByProject.a).toHaveLength(1);

      // App.tsx does not await this call, so a rejection here would go unhandled.
      await expect(useProjectStore.getState().loadPausedTasks()).resolves.toBeUndefined();
      expect(pausedTasks).toHaveBeenCalledTimes(2);
      expect(useProjectStore.getState().pausedTasksByProject.a[0].title).toBe('One');
    } finally {
      consoleError.mockRestore();
      vi.unstubAllGlobals();
      useProjectStore.getState().applyPausedTasks({});
    }
  });
});

describe('applyPausedTasks', () => {
  it('does not touch the store state when the pushed map equals the held one', () => {
    useProjectStore.getState().applyPausedTasks({ a: [entry('t1', 'One')] });
    const held = useProjectStore.getState().pausedTasksByProject;
    const listener = vi.fn();
    const unsubscribe = useProjectStore.subscribe(listener);
    try {
      useProjectStore.getState().applyPausedTasks({ a: [entry('t1', 'One')] });
      expect(listener).not.toHaveBeenCalled();
      expect(useProjectStore.getState().pausedTasksByProject).toBe(held);

      useProjectStore.getState().applyPausedTasks({ a: [entry('t1', 'Changed')] });
      expect(listener).toHaveBeenCalledTimes(1);
      expect(useProjectStore.getState().pausedTasksByProject.a[0].title).toBe('Changed');
    } finally {
      unsubscribe();
      useProjectStore.getState().applyPausedTasks({});
    }
  });
});
