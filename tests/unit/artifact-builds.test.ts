/**
 * One build is one version (#1370 [47]): the save tool replaces a version only
 * for a save in the same session's same turn. A user loses the one-version
 * build if this matches too little, and an agent's earlier, fixed version if it
 * matches too much.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { buildTurnOf, buildVersionFor, closeArtifactBuild, noteBuildSave, resetArtifactBuilds } from '../../src/main/artifacts/local/artifact-builds';

const PROJECT = 'project-1';
const TASK = 'task-1';
const ARTIFACT = 'abcdefghijkl';

afterEach(() => resetArtifactBuilds());

describe('artifact builds', () => {
  it('matches the same session and turn only', () => {
    const turn = { sessionId: 'session-a', turnStartedAt: 1000 };
    expect(buildVersionFor(PROJECT, TASK, ARTIFACT, turn)).toBeUndefined();
    noteBuildSave(PROJECT, TASK, ARTIFACT, turn, 3);
    expect(buildVersionFor(PROJECT, TASK, ARTIFACT, turn)).toBe(3);
    // The next turn of the same session starts a new version.
    expect(buildVersionFor(PROJECT, TASK, ARTIFACT, { sessionId: 'session-a', turnStartedAt: 2000 })).toBeUndefined();
    // Another session saving the same artifact in a turn of its own does too.
    expect(buildVersionFor(PROJECT, TASK, ARTIFACT, { sessionId: 'session-b', turnStartedAt: 1000 })).toBeUndefined();
    // So does the same artifact id under another task.
    expect(buildVersionFor(PROJECT, 'task-2', ARTIFACT, turn)).toBeUndefined();
  });

  it('never replaces for a caller with no known turn', () => {
    expect(buildTurnOf(null, () => 1000)).toBeNull();
    expect(buildTurnOf('session-a', () => null)).toBeNull();
    noteBuildSave(PROJECT, TASK, ARTIFACT, null, 1);
    expect(buildVersionFor(PROJECT, TASK, ARTIFACT, null)).toBeUndefined();
    expect(buildTurnOf('session-a', () => 1000)).toEqual({ sessionId: 'session-a', turnStartedAt: 1000 });
  });

  it('makes a new version after notes reach the agent, even inside the same turn', () => {
    const turn = { sessionId: 'session-a', turnStartedAt: 1000 };
    noteBuildSave(PROJECT, TASK, ARTIFACT, turn, 1);
    noteBuildSave(PROJECT, TASK, 'mnopqrstuvwx', turn, 4);
    closeArtifactBuild(PROJECT, TASK, ARTIFACT);
    expect(buildVersionFor(PROJECT, TASK, ARTIFACT, turn)).toBeUndefined();
    // Only the artifact the notes were on.
    expect(buildVersionFor(PROJECT, TASK, 'mnopqrstuvwx', turn)).toBe(4);
  });

  it('follows the newest version a turn saved', () => {
    const turn = { sessionId: 'session-a', turnStartedAt: 1000 };
    noteBuildSave(PROJECT, TASK, ARTIFACT, turn, 1);
    noteBuildSave(PROJECT, TASK, ARTIFACT, { sessionId: 'session-a', turnStartedAt: 2000 }, 2);
    expect(buildVersionFor(PROJECT, TASK, ARTIFACT, turn)).toBeUndefined();
    expect(buildVersionFor(PROJECT, TASK, ARTIFACT, { sessionId: 'session-a', turnStartedAt: 2000 })).toBe(2);
  });
});
