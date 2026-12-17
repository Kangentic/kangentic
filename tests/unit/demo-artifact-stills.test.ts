/**
 * The sample install's artifact stills and the record's version cut (tests/captures/helpers).
 *
 * What a visitor loses if this breaks: the Artifacts timeline shows another save's picture for a
 * version, or a frame as of v2 still shows v3's notes and a publish that had not happened yet.
 * What the build loses: a missing or stray still ships silently instead of failing the build.
 *
 * Pinned: loadDemoArtifactStills' keys, refusals and ignored folder metadata, and
 * artifactAsOfVersion's cut. Stills are written under os.tmpdir().
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LocalArtifact } from '../../src/shared/types';
import { loadDemoArtifactStills, type DemoArtifact } from '../captures/helpers/demo-artifacts';
import { artifactAsOfVersion } from '../captures/helpers/demo-dataset';

function artifactRecord(id: string, versionNumbers: number[]): LocalArtifact {
  return {
    id,
    taskId: 'task-1',
    name: id,
    kind: 'canvas',
    original: null,
    versions: versionNumbers.map((number) => ({ number, savedAt: `2030-01-0${number}T10:00:00.000Z`, bytes: number })),
    nextVersion: Math.max(...versionNumbers) + 1,
    createdAt: '2030-01-01T09:00:00.000Z',
    updatedAt: '2030-01-01T10:00:00.000Z',
  };
}

function demoArtifacts(...records: LocalArtifact[]): Record<string, DemoArtifact> {
  return Object.fromEntries(records.map((artifact) => [artifact.id, { artifact, folders: {} }]));
}

describe('loadDemoArtifactStills', () => {
  const cleanup: string[] = [];
  afterEach(() => {
    for (const directory of cleanup.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
  });

  function stillsDir(layout: Record<string, Record<string, string>>): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-artifact-stills-'));
    cleanup.push(root);
    for (const [folder, files] of Object.entries(layout)) {
      fs.mkdirSync(path.join(root, folder), { recursive: true });
      for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(root, folder, name), content);
    }
    return root;
  }

  const artifacts = demoArtifacts(artifactRecord('a1', [1, 2]));

  it('keys each still `id:version` with its bytes', () => {
    const stills = loadDemoArtifactStills(artifacts, stillsDir({ a1: { 'v1.jpg': 'one', 'v2.jpg': 'two' } }));
    expect(Object.keys(stills).sort()).toEqual(['a1:1', 'a1:2']);
    expect(stills['a1:1'].toString()).toBe('one');
    expect(stills['a1:2'].toString()).toBe('two');
  });

  it('yields nothing for an artifact with no stills folder, or a missing stills dir', () => {
    expect(loadDemoArtifactStills(artifacts, stillsDir({}))).toEqual({});
    expect(loadDemoArtifactStills(artifacts, path.join(os.tmpdir(), 'demo-artifact-stills-absent-dir'))).toEqual({});
  });

  it('refuses a folder for an artifact nothing recorded', () => {
    expect(() => loadDemoArtifactStills(artifacts, stillsDir({ ghost: { 'v1.jpg': 'x' } }))).toThrow(/nothing recorded/);
  });

  it('refuses a still for a version the record does not list', () => {
    expect(() => loadDemoArtifactStills(artifacts, stillsDir({ a1: { 'v1.jpg': 'x', 'v2.jpg': 'x', 'v3.jpg': 'x' } }))).toThrow(/does not list/);
  });

  it('refuses a listed version with no still', () => {
    expect(() => loadDemoArtifactStills(artifacts, stillsDir({ a1: { 'v1.jpg': 'x' } }))).toThrow(/none for v2/);
  });

  it('ignores the files Finder and Explorer leave', () => {
    const dir = stillsDir({ a1: { 'v1.jpg': 'one', 'v2.jpg': 'two', '.DS_Store': 'x', 'Thumbs.db': 'x', 'desktop.ini': 'x' } });
    expect(Object.keys(loadDemoArtifactStills(artifacts, dir)).sort()).toEqual(['a1:1', 'a1:2']);
  });
});

describe('artifactAsOfVersion', () => {
  function threeVersions(): LocalArtifact {
    return {
      ...artifactRecord('a1', [1, 2, 3]),
      pendingPrompt: ['a later note'],
      published: { url: 'https://example.com/a1', version: 3, publishedAt: '2030-01-03T11:00:00.000Z' },
      updatedAt: '2030-01-03T10:00:00.000Z',
    };
  }

  it('cuts the record back to the version: its versions, next number and update time, no later notes or publish', () => {
    const cut = artifactAsOfVersion(threeVersions(), 2);
    expect(cut.versions.map((version) => version.number)).toEqual([1, 2]);
    expect(cut.nextVersion).toBe(3);
    expect(cut.updatedAt).toBe('2030-01-02T10:00:00.000Z');
    expect('pendingPrompt' in cut).toBe(false);
    expect('published' in cut).toBe(false);
  });

  it('returns the record itself as of its newest version', () => {
    const full = threeVersions();
    expect(artifactAsOfVersion(full, 3)).toBe(full);
  });

  it('refuses a version the record does not have', () => {
    expect(() => artifactAsOfVersion(threeVersions(), 9)).toThrow(/no v9/);
  });
});
