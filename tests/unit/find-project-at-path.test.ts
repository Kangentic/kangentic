/**
 * `findProjectAtPath` is the one lookup `openProjectByPath`, the Add Project probe and
 * `kangentic_register_project` share to decide whether a folder is already a project.
 *
 * What a user loses if it breaks: the same folder registered twice (a second board
 * over one `.kangentic/`) when it is typed with a trailing separator, or in another
 * case on Windows. `openProjectByPath` needs a heavy harness to reach this call
 * (project-open-lifecycle.test.ts), so the lookup is pinned directly here and
 * `probeFolder` is pinned through its handler in project-probe-path-handler.test.ts.
 */
import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { findProjectAtPath } from '../../src/main/ipc/helpers/project-create';
import type { Project } from '../../src/shared/types';

function project(id: string, projectPath: string): Project {
  return { id, name: id, path: projectPath } as Project;
}

describe('findProjectAtPath', () => {
  const registered = path.resolve(path.join('mock', 'projects', 'Alpha'));
  const projects = [project('other', path.resolve(path.join('mock', 'projects', 'Beta'))), project('alpha', registered)];

  it('finds the project at the exact folder', () => {
    expect(findProjectAtPath(projects, registered)?.id).toBe('alpha');
  });

  it('finds the project when the typed folder has a trailing separator', () => {
    expect(findProjectAtPath(projects, registered + path.sep)?.id).toBe('alpha');
  });

  it('finds the project when the stored path has a trailing separator', () => {
    expect(findProjectAtPath([project('alpha', registered + path.sep)], registered)?.id).toBe('alpha');
  });

  it.skipIf(process.platform !== 'win32')('finds the project when the folder is typed in another case on Windows', () => {
    expect(findProjectAtPath(projects, registered.toUpperCase())?.id).toBe('alpha');
  });

  it('returns undefined for a different folder, including a sibling that shares a prefix', () => {
    expect(findProjectAtPath(projects, registered + '-copy')).toBeUndefined();
    expect(findProjectAtPath([], registered)).toBeUndefined();
  });
});
