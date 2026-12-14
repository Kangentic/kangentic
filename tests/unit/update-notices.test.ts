/**
 * What the app says about its own updates, and when. A launch opens on the
 * Updates page once per version (task #1425) and a downloaded version toasts
 * once (task #1264). A wrong answer here is the update fatigue both tasks were
 * opened against: a page in the way of every launch, or a toast on every check.
 */
import { describe, expect, it } from 'vitest';
import { landsOnUpdates, newSinceVersion, newUpdateToastDecision } from '../../src/renderer/lib/update-notices';

describe('landsOnUpdates', () => {
  it('lands after the version changes, and not once the user has seen it', () => {
    expect(landsOnUpdates({ appVersion: '0.66.0', lastSeenVersion: '0.63.0' })).toBe(true);
    expect(landsOnUpdates({ appVersion: '0.66.0', lastSeenVersion: '0.66.0' })).toBe(false);
  });

  it('lands for an install from before the key, which has none recorded', () => {
    expect(landsOnUpdates({ appVersion: '0.66.0', lastSeenVersion: '' })).toBe(true);
  });

  it('never lands on a version it could not read', () => {
    expect(landsOnUpdates({ appVersion: null, lastSeenVersion: '0.63.0' })).toBe(false);
  });
});

describe('newSinceVersion', () => {
  it('counts from the version the user came from, so a skipped release is new too', () => {
    expect(newSinceVersion('0.63.0', '0.66.0')).toBe('0.63.0');
    // Compared as versions, not as text.
    expect(newSinceVersion('0.9.0', '0.10.0')).toBe('0.9.0');
  });

  it('counts from the running version with nothing to come from, or on a downgrade', () => {
    expect(newSinceVersion(null, '0.66.0')).toBe('0.66.0');
    expect(newSinceVersion('', '0.66.0')).toBe('0.66.0');
    expect(newSinceVersion('0.67.0', '0.66.0')).toBe('0.66.0');
  });
});

describe('newUpdateToastDecision', () => {
  const base = {
    configLoading: false,
    phase: 'ready' as const,
    pendingVersion: '0.66.0',
    lastSeenReleaseNotesVersion: '0.65.0',
    pageOpen: false,
    landing: false,
  };

  it('toasts a newly downloaded version once', () => {
    expect(newUpdateToastDecision(base)).toBe('toast');
    expect(newUpdateToastDecision({ ...base, lastSeenReleaseNotesVersion: '0.66.0' })).toBe('none');
  });

  it('only records the version while the Updates page shows it', () => {
    expect(newUpdateToastDecision({ ...base, pageOpen: true })).toBe('record');
  });

  it('neither toasts nor records while the launch is still on the page, which may be to an empty room', () => {
    expect(newUpdateToastDecision({ ...base, pageOpen: true, landing: true })).toBe('none');
    expect(newUpdateToastDecision({ ...base, pageOpen: false, landing: true })).toBe('none');
  });

  it('says nothing before the download is done or while config loads', () => {
    expect(newUpdateToastDecision({ ...base, phase: 'downloading' })).toBe('none');
    expect(newUpdateToastDecision({ ...base, phase: 'checking', pendingVersion: undefined })).toBe('none');
    expect(newUpdateToastDecision({ ...base, phase: 'blocked' })).toBe('none');
    expect(newUpdateToastDecision({ ...base, configLoading: true })).toBe('none');
  });

  it('still toasts a version that arrived while the restart waits', () => {
    expect(newUpdateToastDecision({ ...base, phase: 'waiting' })).toBe('toast');
  });
});
