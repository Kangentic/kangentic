import { beforeEach, describe, expect, it, vi } from 'vitest';

type SpinnerWaitModule = typeof import('../../src/renderer/utils/spinner-wait');

/** A fresh copy per test: the module keeps the wait in module scope. */
async function loadSpinnerWait(): Promise<SpinnerWaitModule> {
  vi.resetModules();
  return import('../../src/renderer/utils/spinner-wait');
}

describe('spinner wait', () => {
  let spinnerWait: SpinnerWaitModule;

  beforeEach(async () => {
    spinnerWait = await loadSpinnerWait();
  });

  it('gives the first spinner the whole wait', () => {
    expect(spinnerWait.spinnerWaitRemainingMs(1_000)).toBe(spinnerWait.SPINNER_WAIT_MS);
    expect(spinnerWait.beginSpinnerWait(1_000)).toBe(spinnerWait.SPINNER_WAIT_MS);
    expect(spinnerWait.spinnerWaitRemainingMs(1_150)).toBe(50);
    expect(spinnerWait.spinnerWaitRemainingMs(1_200)).toBe(0);
    expect(spinnerWait.spinnerWaitRemainingMs(5_000)).toBe(0);
  });

  it('counts a spinner that replaces another in the same commit from the first one', () => {
    spinnerWait.beginSpinnerWait(1_000);
    // One step of the wait ends and the next begins: the unmount, then the mount.
    spinnerWait.endSpinnerWait(1_120);
    expect(spinnerWait.beginSpinnerWait(1_120)).toBe(80);
    // A third step past the 200 ms shows at once.
    spinnerWait.endSpinnerWait(1_400);
    expect(spinnerWait.spinnerWaitRemainingMs(1_400)).toBe(0);
    expect(spinnerWait.beginSpinnerWait(1_400)).toBe(0);
  });

  it('reads the clock before it joins, so a replacement knows on its first render', () => {
    spinnerWait.beginSpinnerWait(1_000);
    // The replacement renders while the first is still mounted.
    expect(spinnerWait.spinnerWaitRemainingMs(1_300)).toBe(0);
    spinnerWait.endSpinnerWait(1_300);
    expect(spinnerWait.beginSpinnerWait(1_300)).toBe(0);
  });

  it('keeps the wait across a short gap between two steps', () => {
    spinnerWait.beginSpinnerWait(1_000);
    spinnerWait.endSpinnerWait(1_100);
    expect(spinnerWait.beginSpinnerWait(1_100 + spinnerWait.SPINNER_STREAK_GAP_MS)).toBe(50);
  });

  it('starts over for a spinner that mounts after the wait is over', () => {
    spinnerWait.beginSpinnerWait(1_000);
    spinnerWait.endSpinnerWait(1_500);
    const later = 1_500 + spinnerWait.SPINNER_STREAK_GAP_MS + 1;
    expect(spinnerWait.spinnerWaitRemainingMs(later)).toBe(spinnerWait.SPINNER_WAIT_MS);
    expect(spinnerWait.beginSpinnerWait(later)).toBe(spinnerWait.SPINNER_WAIT_MS);
  });

  it('holds the wait while any spinner is still mounted', () => {
    spinnerWait.beginSpinnerWait(1_000);
    spinnerWait.beginSpinnerWait(1_010);
    spinnerWait.endSpinnerWait(1_050);
    // One is still mounted, so a spinner far later joins the same wait.
    expect(spinnerWait.beginSpinnerWait(9_000)).toBe(0);
  });

  it('survives an unmount it never saw mount', () => {
    spinnerWait.endSpinnerWait(1_000);
    expect(spinnerWait.beginSpinnerWait(2_000)).toBe(spinnerWait.SPINNER_WAIT_MS);
    spinnerWait.endSpinnerWait(2_100);
    expect(spinnerWait.spinnerWaitRemainingMs(5_000)).toBe(spinnerWait.SPINNER_WAIT_MS);
  });
});
