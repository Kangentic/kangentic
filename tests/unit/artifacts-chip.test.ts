/**
 * What the artifacts chip counts and where its click lands (#1370): a link and the
 * copy its first open made are one artifact, so the chip never counts it twice.
 */
import { describe, expect, it } from 'vitest';
import { onlyArtifactId, taskArtifactCount } from '../../src/renderer/components/artifacts/ArtifactsChip';
import type { LocalArtifactSummary, TaskArtifact } from '../../src/shared/types';

const STAMP = '2026-12-01T00:00:00.000Z';

function link(url: string): TaskArtifact {
  return { url, name: null, source: 'manual', added_at: STAMP } as TaskArtifact;
}

function summary(id: string, originalUrl: string | null): LocalArtifactSummary {
  return { id, name: 'Pricing', kind: 'page', latestVersion: 1, originalKind: originalUrl ? 'web' : null, originalUrl, published: null, createdAt: STAMP, updatedAt: STAMP };
}

describe('the artifacts chip', () => {
  it('opens a task with one local artifact on that artifact', () => {
    const task = { artifacts: [], local_artifacts: [summary('own', null)] };
    expect(taskArtifactCount(task)).toBe(1);
    expect(onlyArtifactId(task)).toBe('own');
  });

  it('counts a link and its local copy once and opens the copy', () => {
    const task = { artifacts: [link('https://example.test/')], local_artifacts: [summary('copy', 'https://example.test/')] };
    expect(taskArtifactCount(task)).toBe(1);
    expect(onlyArtifactId(task)).toBe('copy');
  });

  it('answers null for a lone link that has no copy, so the overview opens', () => {
    const task = { artifacts: [link('https://example.test/')], local_artifacts: [] };
    expect(taskArtifactCount(task)).toBe(1);
    expect(onlyArtifactId(task)).toBeNull();
  });
});
