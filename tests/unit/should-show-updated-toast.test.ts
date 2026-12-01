/**
 * The two update toasts show once per version (task #1264, decisions 2A and 5A).
 * A wrong answer here is the update fatigue the task was opened against: a toast
 * on every launch, or one on every check.
 */
import { describe, expect, it } from 'vitest';
import { newUpdateToastDecision, shouldShowUpdatedToast } from '../../src/renderer/lib/should-show-updated-toast';

describe('shouldShowUpdatedToast', () => {
  it('waits for the version and the config', () => {
    expect(shouldShowUpdatedToast({ appVersion: null, configLoading: false, lastWhatsNewShownVersion: '' })).toBe('wait');
    expect(shouldShowUpdatedToast({ appVersion: '0.66.0', configLoading: true, lastWhatsNewShownVersion: '' })).toBe('wait');
  });

  it('opens once after the version changes, and skips once it is recorded', () => {
    expect(shouldShowUpdatedToast({ appVersion: '0.66.0', configLoading: false, lastWhatsNewShownVersion: '0.63.0' })).toBe('open');
    expect(shouldShowUpdatedToast({ appVersion: '0.66.0', configLoading: false, lastWhatsNewShownVersion: '0.66.0' })).toBe('skip');
  });

  it('opens once for an install from before the key, which has none recorded', () => {
    expect(shouldShowUpdatedToast({ appVersion: '0.66.0', configLoading: false, lastWhatsNewShownVersion: '' })).toBe('open');
  });
});

describe('newUpdateToastDecision', () => {
  const base = {
    configLoading: false,
    phase: 'ready' as const,
    pendingVersion: '0.66.0',
    lastSeenReleaseNotesVersion: '0.65.0',
    pageOpen: false,
  };

  it('toasts a newly downloaded version once', () => {
    expect(newUpdateToastDecision(base)).toBe('toast');
    expect(newUpdateToastDecision({ ...base, lastSeenReleaseNotesVersion: '0.66.0' })).toBe('none');
  });

  it('only records the version while the Updates page shows it', () => {
    expect(newUpdateToastDecision({ ...base, pageOpen: true })).toBe('record');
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
