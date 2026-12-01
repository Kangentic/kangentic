/**
 * Guards the invariant that lib/baked-release-notes.ts actually inlines
 * something for the version this build ships.
 *
 * The Updates page shows these notes for the running version whenever the
 * release history has not loaded (offline, or GitHub refused the request). If a
 * future `/release` cut ever ships RELEASE_NOTES.md empty or whitespace-only,
 * `bakedReleaseNotes` becomes '' and that fallback reads "This release has no
 * notes." The UI tier cannot cover this: there is no injection point for the
 * build-time baked notes, so this one assertion on the real module is the only
 * place this invariant can be pinned.
 */
import { describe, it, expect } from 'vitest';
import { bakedReleaseNotes } from '../../src/renderer/lib/baked-release-notes';

describe('bakedReleaseNotes (shipped RELEASE_NOTES.md)', () => {
  it('is non-empty for the version this build actually ships', () => {
    expect(bakedReleaseNotes.length).toBeGreaterThan(0);
  });
});
