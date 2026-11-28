/**
 * The retrieval worker's reply backstop for a project closed for deletion
 * (`worker/closed-projects.ts`, Sentry DESKTOP-61).
 *
 * A request that held a project's database across an await, past a
 * `project.close`, fails on the shut handle with better-sqlite3's TypeError,
 * which main reports as a defect. The worker replies for it with the plain
 * closed error `getDb` throws, which main skips. This pins which failures are
 * rewritten: only the shut-handle failure of a request whose own project is
 * closed, and never `project.close`'s own, so a real defect anywhere else,
 * including one in a request that overlaps the delete, still reaches main as
 * it was.
 *
 * Red-green: make `closedProjectFailure` return `error` unchanged and the
 * first two cases fail on their message; drop its `project.close` exemption and
 * the close's own case fails; drop its shut-handle match and the defect of a
 * closed project's request is rewritten.
 *
 * Tier: Unit.
 */
import { describe, it, expect } from 'vitest';
import { closedProjectFailure } from '../../src/main/retrieval/worker/closed-projects';
import { errorShapeOf } from '../../src/main/retrieval/worker/protocol';

const closedIds = new Set(['project-deleted']);
const isClosed = (projectId: string): boolean => closedIds.has(projectId);

describe('closedProjectFailure', () => {
  it('replies for a closed project with the plain closed error, keeping the original as its cause', () => {
    const shutHandle = new TypeError('The database connection is not open');

    const failure = closedProjectFailure(shutHandle, 'index.buildWhenQuiet', { projectId: 'project-deleted', jobId: 'upkeep-1' }, isClosed);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe('Project project-deleted was closed for deletion');
    expect((failure as Error).cause).toBe(shutHandle);
    // What the reply carries: main reports a TypeError, and skips a plain Error.
    expect(errorShapeOf(failure)).toEqual({ errorName: 'Error' });
  });

  it('rewrites a failure whose direct cause is the shut-handle TypeError', () => {
    const wrapped = new Error('index step failed', { cause: new TypeError('The database connection is not open') });

    const failure = closedProjectFailure(wrapped, 'index.sweep', { projectId: 'project-deleted' }, isClosed);

    expect((failure as Error).message).toBe('Project project-deleted was closed for deletion');
    expect((failure as Error).cause).toBe(wrapped);
  });

  it('leaves a defect of a closed project\'s request unchanged when it is not the shut handle', () => {
    const defect = new TypeError('Cannot read properties of undefined');

    expect(closedProjectFailure(defect, 'index.sweep', { projectId: 'project-deleted' }, isClosed)).toBe(defect);
  });

  it.each([
    { name: 'a project that is still open', method: 'index.sweep', params: { projectId: 'project-open' } },
    { name: 'a request that names no project', method: 'db.checkpoint', params: { projectIds: ['project-deleted'] } },
    { name: 'a request with no params', method: 'index.rebuild', params: undefined },
    // The close marks the project closed before it closes anything, so its own
    // failure would otherwise always read as the expected close.
    { name: 'project.close itself', method: 'project.close', params: { projectId: 'project-deleted' } },
  ])('leaves the shut-handle failure of $name unchanged', ({ method, params }) => {
    const shutHandle = new TypeError('The database connection is not open');

    expect(closedProjectFailure(shutHandle, method, params, isClosed)).toBe(shutHandle);
  });
});
